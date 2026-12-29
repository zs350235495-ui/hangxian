/**
 * IndexNow 安全增量推送脚本（Node.js 20+ 原生无外部依赖）
 *
 * 安全门禁（TASK 06-B）：
 * 1. 密钥仅从根目录 32 位十六进制 *.txt 文件动态读取，不在源码、日志或报告中输出明文。
 * 2. 默认禁止无参全量推送；必须显式指定增量来源（--urls 或 --from-git-diff）或 --allow-full-sitemap。
 * 3. 先读取【线上正式】sitemap.xml，绝不把本地文件存在误判为 URL 已上线。
 * 4. 对每个待提交 URL 执行真实线上 HTTP 请求（redirect: 'manual'）：
 *    仅允许返回 HTTP 200 且线上 Canonical 匹配、且位于正式 Sitemap 中的规范 URL；
 *    任一 404 / 5xx / 3xx 跳转 / 超时 / Canonical 异常立即停止处理，禁止向网关推送。
 * 5. 推送成功后在首个返回 200/202 的联盟节点即停，避免向 4 个网关重复提交。
 * 6. 明确区分「IndexNow 接收成功」与「搜索引擎实际收录」。
 * 7. 支持 --dry-run（仅校验并生成报告，不发送任何推送请求）；真实推送需显式 --confirm-submit。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const HOST = 'hangxianyinhang.com';
const ORIGIN = `https://${HOST}`;
const LIVE_SITEMAP_URL = `${ORIGIN}/sitemap.xml`;
const REQUEST_TIMEOUT_MS = 15000;
const ENDPOINTS = [
    { name: 'IndexNow 官方通用网关', url: 'https://api.indexnow.org/indexnow' },
    { name: 'Bing 官方直连网关', url: 'https://www.bing.com/indexnow' },
    { name: 'Yandex 网关', url: 'https://yandex.com/indexnow' },
    { name: 'Seznam 网关', url: 'https://search.seznam.cz/indexnow' }
];

const ROOT_DIR = path.resolve(__dirname, '..');

function maskKey(key) {
    if (!key || key.length < 8) return '****';
    return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

// 1. 动态发现根目录 32 位十六进制 IndexNow 密钥文件（严禁打印明文密钥或完整密钥 URL）
function findKey() {
    const files = fs.readdirSync(ROOT_DIR);
    const keyFile = files.find(f => /^[0-9a-f]{32}\.txt$/i.test(f));
    if (!keyFile) {
        throw new Error('未在项目根目录找到 32 位十六进制的 IndexNow 密钥文件！');
    }
    const key = keyFile.replace(/\.txt$/i, '');
    return {
        key,
        keyMasked: maskKey(key),
        keyLocation: `${ORIGIN}/${keyFile}`,
        keyLocationMasked: `${ORIGIN}/${maskKey(key)}.txt`
    };
}

// 2. 解析命令行参数
function parseArgs(argv) {
    const opts = {
        dryRun: false,
        confirmSubmit: false,
        allowFullSitemap: false,
        fromGitDiff: null,
        urls: [],
        reportFile: null,
        concurrency: 4
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '--confirm-submit') {
            opts.confirmSubmit = true;
        } else if (arg === '--allow-full-sitemap') {
            opts.allowFullSitemap = true;
        } else if (arg === '--from-git-diff') {
            const baseRef = argv[i + 1];
            if (!baseRef || baseRef.startsWith('--')) {
                throw new Error('--from-git-diff 需要提供基准 ref（例如 HEAD~1 或 commit SHA）');
            }
            const nextArg = argv[i + 2];
            if (nextArg && !nextArg.startsWith('--')) {
                opts.fromGitDiff = { baseRef, headRef: nextArg };
                i += 2;
            } else {
                opts.fromGitDiff = { baseRef, headRef: 'HEAD' };
                i += 1;
            }
        } else if (arg === '--urls') {
            const raw = argv[i + 1];
            if (!raw || raw.startsWith('--')) {
                throw new Error('--urls 需要提供至少一个 URL');
            }
            for (const part of raw.split(/[\s,;]+/)) {
                if (part.trim()) opts.urls.push(part.trim());
            }
            i += 1;
        } else if (arg === '--report-file') {
            const file = argv[i + 1];
            if (!file || file.startsWith('--')) {
                throw new Error('--report-file 需要提供输出文件路径');
            }
            opts.reportFile = path.resolve(file);
            i += 1;
        } else if (arg.startsWith('--')) {
            throw new Error(`未知参数: ${arg}`);
        } else {
            opts.urls.push(arg.trim());
        }
    }

    // 默认保护：未显式指定 --confirm-submit 时强制走 dry-run，防止误推送
    if (!opts.confirmSubmit) {
        opts.dryRun = true;
    }
    return opts;
}

// 3. 将仓库 HTML 文件路径映射为规范 Clean URL
function htmlPathToCanonicalUrl(relPath) {
    const norm = relPath.replace(/\\/g, '/').trim();
    if (!norm.endsWith('.html')) return null;
    if (norm === '404.html' || norm === 'go.html') return null;
    if (norm === 'index.html') return `${ORIGIN}/`;
    if (norm.endsWith('/index.html')) {
        return `${ORIGIN}/${norm.slice(0, -'index.html'.length)}`;
    }
    return `${ORIGIN}/${norm.slice(0, -'.html'.length)}`;
}

// 4. 从 Git 提交差异提取新增或修改的规范 URL
function getUrlsFromGitDiff(baseRef, headRef) {
    const out = execFileSync(
        'git',
        ['diff', '--name-only', '--diff-filter=ACMR', baseRef, headRef],
        { cwd: ROOT_DIR, encoding: 'utf8' }
    );
    const urls = [];
    for (const line of out.split(/\r?\n/)) {
        const mapped = htmlPathToCanonicalUrl(line);
        if (mapped) urls.push(mapped);
    }
    return Array.from(new Set(urls));
}

// 5. 提取 Sitemap <loc> 列表
function parseSitemapLocs(xmlText) {
    const matches = xmlText.match(/<loc>(.*?)<\/loc>/g) || [];
    return Array.from(new Set(matches.map(tag => tag.replace(/<\/?loc>/g, '').trim()).filter(Boolean)));
}

// 6. 读取线上正式 sitemap.xml
async function fetchLiveSitemap() {
    const res = await fetch(LIVE_SITEMAP_URL, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (res.status !== 200) {
        throw new Error(`正式 Sitemap 异常: ${LIVE_SITEMAP_URL} 返回 HTTP ${res.status}（要求 200）`);
    }
    const xml = await res.text();
    const urls = parseSitemapLocs(xml);
    if (urls.length === 0) {
        throw new Error(`正式 Sitemap 未包含任何 <loc> URL: ${LIVE_SITEMAP_URL}`);
    }
    return urls;
}

// 7. 规范性静态校验（不包含网络）
function validateUrlFormat(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return { ok: false, reason: 'INVALID_URL_FORMAT' };
    }
    if (parsed.origin !== ORIGIN) return { ok: false, reason: 'WRONG_ORIGIN' };
    if (parsed.search || parsed.hash) return { ok: false, reason: 'HAS_QUERY_OR_HASH' };
    if (parsed.pathname.endsWith('.html')) return { ok: false, reason: 'NON_CANONICAL_HTML_EXT' };
    if (parsed.pathname.startsWith('/go/')) return { ok: false, reason: 'DISALLOWED_GO_PATH' };
    return { ok: true, url: parsed.toString() };
}

// 8. 提取 HTML Canonical 标签
function extractCanonical(html) {
    const m1 = html.match(/<link\b[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i);
    if (m1) return m1[1].trim();
    const m2 = html.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']canonical["']/i);
    if (m2) return m2[1].trim();
    return '';
}

// 9. 执行单个 URL 线上 HTTP 200 + Canonical 门禁检查
async function verifyLiveUrl(url, liveSitemapSet) {
    const fmt = validateUrlFormat(url);
    if (!fmt.ok) {
        return { url, httpStatus: null, canonicalMatch: false, inLiveSitemap: false, passed: false, reason: fmt.reason };
    }
    const inLiveSitemap = liveSitemapSet.has(fmt.url);
    if (!inLiveSitemap) {
        return { url: fmt.url, httpStatus: null, canonicalMatch: false, inLiveSitemap: false, passed: false, reason: 'NOT_IN_LIVE_SITEMAP' };
    }
    try {
        const res = await fetch(fmt.url, {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        const status = res.status;
        if (status >= 300 && status < 400) {
            return {
                url: fmt.url,
                httpStatus: status,
                redirectLocation: res.headers.get('location') || '',
                canonicalMatch: false,
                inLiveSitemap: true,
                passed: false,
                reason: `UNEXPECTED_REDIRECT_${status}`
            };
        }
        if (status !== 200) {
            return {
                url: fmt.url,
                httpStatus: status,
                canonicalMatch: false,
                inLiveSitemap: true,
                passed: false,
                reason: `HTTP_STATUS_${status}`
            };
        }
        const html = await res.text();
        const canonical = extractCanonical(html);
        if (canonical !== fmt.url) {
            return {
                url: fmt.url,
                httpStatus: status,
                canonicalFound: canonical || 'MISSING',
                canonicalMatch: false,
                inLiveSitemap: true,
                passed: false,
                reason: 'CANONICAL_MISMATCH'
            };
        }
        return {
            url: fmt.url,
            httpStatus: status,
            canonicalFound: canonical,
            canonicalMatch: true,
            inLiveSitemap: true,
            passed: true,
            reason: 'OK'
        };
    } catch (err) {
        const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        return {
            url: fmt.url,
            httpStatus: null,
            canonicalMatch: false,
            inLiveSitemap: true,
            passed: false,
            reason: isTimeout ? 'TIMEOUT' : `NETWORK_ERROR:${err.message}`
        };
    }
}

// 10. 并发受控校验
async function runWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    let idx = 0;
    async function worker() {
        while (idx < items.length) {
            const current = idx++;
            results[current] = await fn(items[current]);
        }
    }
    const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
    await Promise.all(workers);
    return results;
}

// 11. 验证线上密钥文件可达（不泄露密钥明文）
async function verifyLiveKeyFile(keyInfo) {
    try {
        const res = await fetch(keyInfo.keyLocation, {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (res.status !== 200) {
            return { ok: false, status: res.status, reason: `KEY_FILE_HTTP_${res.status}` };
        }
        const body = (await res.text()).trim();
        if (body !== keyInfo.key) {
            return { ok: false, status: res.status, reason: 'KEY_FILE_CONTENT_MISMATCH' };
        }
        return { ok: true, status: res.status, reason: 'OK' };
    } catch (err) {
        return { ok: false, status: null, reason: `KEY_FILE_ERROR:${err.message}` };
    }
}

// 12. 单网关推送（不回显密钥）
async function tryPushToEndpoint(endpoint, payload) {
    try {
        console.log(`[IndexNow] 正在向 [${endpoint.name}] (${endpoint.url}) 提交 ${payload.urlList.length} 条已验真 URL...`);
        const response = await fetch(endpoint.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        const status = response.status;
        if (status === 200 || status === 202) {
            console.log(`[IndexNow] ✅ [${endpoint.name}] 接收成功，HTTP ${status}`);
            return { name: endpoint.name, url: endpoint.url, success: true, httpStatus: status };
        }
        const body = (await response.text()).slice(0, 200);
        console.warn(`[IndexNow] ⚠️ [${endpoint.name}] 非成功响应 HTTP ${status}: ${body || '无'}`);
        return { name: endpoint.name, url: endpoint.url, success: false, httpStatus: status };
    } catch (err) {
        console.warn(`[IndexNow] ⚠️ [${endpoint.name}] 请求异常: ${err.message}`);
        return { name: endpoint.name, url: endpoint.url, success: false, httpStatus: null, error: err.message };
    }
}

function writeReport(reportFile, report) {
    if (!reportFile) return;
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), 'utf8');
    console.log(`[IndexNow] 审计报告已写入: ${reportFile}`);
}

async function main() {
    const startedAt = new Date().toISOString();
    const report = {
        timestamp: startedAt,
        host: HOST,
        mode: 'dry-run',
        source: 'unknown',
        keyMasked: '****',
        liveKeyFileCheck: null,
        liveSitemapUrlCount: 0,
        candidateCount: 0,
        verified200Count: 0,
        blockedCount: 0,
        submittedCount: 0,
        failedCount: 0,
        perUrlResults: [],
        gatewayAttempts: [],
        indexingNote: 'IndexNow 返回 HTTP 200/202 仅代表提交已被接收，不代表搜索引擎已完成抓取或收录。'
    };

    let opts;
    try {
        opts = parseArgs(process.argv.slice(2));
        report.mode = opts.dryRun ? 'dry-run' : 'submit';
        console.log(`[IndexNow] 启动安全模式: ${report.mode} | 目标站点: ${HOST}`);

        const keyInfo = findKey();
        report.keyMasked = keyInfo.keyMasked;
        console.log(`[IndexNow] 已加载密钥文件（已脱敏）: ${keyInfo.keyLocationMasked}`);

        // A. 先读取线上正式 sitemap.xml
        const liveSitemapUrls = await fetchLiveSitemap();
        const liveSitemapSet = new Set(liveSitemapUrls);
        report.liveSitemapUrlCount = liveSitemapUrls.length;
        console.log(`[IndexNow] 线上正式 Sitemap 读取成功: ${liveSitemapUrls.length} 条规范 URL`);

        // B. 确定增量候选 URL（禁止无参默认全量推送）
        let candidates = [];
        if (opts.urls.length > 0) {
            report.source = 'explicit-urls';
            candidates = Array.from(new Set(opts.urls));
        } else if (opts.fromGitDiff) {
            report.source = `git-diff:${opts.fromGitDiff.baseRef}..${opts.fromGitDiff.headRef}`;
            candidates = getUrlsFromGitDiff(opts.fromGitDiff.baseRef, opts.fromGitDiff.headRef);
        } else if (opts.allowFullSitemap) {
            report.source = 'live-sitemap-full';
            candidates = liveSitemapUrls;
        } else {
            throw new Error(
                '安全拦截：默认禁止无参全量推送！请使用 --from-git-diff <baseRef> [headRef]、--urls "<u1> <u2>"，或显式传入 --allow-full-sitemap。'
            );
        }

        report.candidateCount = candidates.length;
        if (candidates.length === 0) {
            console.log('[IndexNow] 未检测到需要通知的新增/修改页面，安全退出（0 推送）。');
            writeReport(opts.reportFile, report);
            process.exit(0);
        }

        // C. 线上验证密钥文件
        const keyCheck = await verifyLiveKeyFile(keyInfo);
        report.liveKeyFileCheck = keyCheck;
        if (!keyCheck.ok) {
            throw new Error(`安全拦截：线上 IndexNow 密钥文件校验失败 (${keyCheck.reason})`);
        }
        console.log(`[IndexNow] 线上密钥文件校验通过 (HTTP ${keyCheck.status})`);

        // D. 逐条执行线上 HTTP 200 + Canonical + Sitemap 归属校验
        console.log(`[IndexNow] 正在对 ${candidates.length} 条候选 URL 执行线上 HTTP 200 与 Canonical 门禁校验...`);
        const checks = await runWithConcurrency(candidates, opts.concurrency, u => verifyLiveUrl(u, liveSitemapSet));
        report.perUrlResults = checks;
        const passedUrls = checks.filter(c => c.passed).map(c => c.url);
        const blocked = checks.filter(c => !c.passed);
        report.verified200Count = passedUrls.length;
        report.blockedCount = blocked.length;

        if (blocked.length > 0) {
            report.failedCount = blocked.length;
            console.error(`[IndexNow] ❌ 门禁拦截：${blocked.length}/${candidates.length} 条 URL 未通过线上验证，已停止全部推送！`);
            for (const b of blocked) {
                console.error(`  - [BLOCKED] ${b.url} | HTTP=${b.httpStatus ?? 'ERR'} | 原因=${b.reason}`);
            }
            writeReport(opts.reportFile, report);
            process.exit(1);
        }

        console.log(`[IndexNow] ✅ 全部 ${passedUrls.length} 条候选 URL 通过线上 HTTP 200 与 Canonical 门禁校验。`);

        // E. dry-run 模式止步于校验，绝不发送真实推送
        if (opts.dryRun) {
            console.log('[IndexNow] [DRY-RUN] 未传入 --confirm-submit，跳过实际 IndexNow 网关推送。');
            console.log(`[IndexNow] 提醒：${report.indexingNote}`);
            writeReport(opts.reportFile, report);
            process.exit(0);
        }

        // F. 正式推送（首个成功网关即停）
        const payload = {
            host: HOST,
            key: keyInfo.key,
            keyLocation: keyInfo.keyLocation,
            urlList: passedUrls
        };

        let accepted = false;
        for (const ep of ENDPOINTS) {
            const attempt = await tryPushToEndpoint(ep, payload);
            report.gatewayAttempts.push(attempt);
            if (attempt.success) {
                accepted = true;
                report.submittedCount = passedUrls.length;
                report.failedCount = 0;
                break; // 联盟节点会自动同步，无需向其余网关重复提交
            }
        }

        writeReport(opts.reportFile, report);
        if (accepted) {
            console.log(`[IndexNow] 🎉 已成功提交 ${report.submittedCount} 条已验真 URL。`);
            console.log(`[IndexNow] 提醒：${report.indexingNote}`);
            process.exit(0);
        } else {
            report.failedCount = passedUrls.length;
            console.error('[IndexNow] ❌ 全部 IndexNow 网关提交均失败！');
            writeReport(opts.reportFile, report);
            process.exit(1);
        }
    } catch (err) {
        console.error(`[IndexNow] 终止：${err.message}`);
        report.error = err.message;
        if (opts && opts.reportFile) {
            writeReport(opts.reportFile, report);
        }
        process.exit(1);
    }
}

main();
