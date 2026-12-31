const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const crypto = require('crypto');
const {
  detectAllEnv,
  detectJdk,
  detectShellDir,
  detectUniAppXShellDir,
  detectGradle,
  syncLocalProperties,
} = require('./utils/envDetector');
const { findObjectRange, parseManifestJson } = require('./utils/manifestParser');

// 获取外部真实工作区目录（严禁指向 asar 内部，保障配置/历史/备份持久化在物理磁盘）
function getWorkspaceDir() {
  if (process.env.PORTABLE_EXECUTABLE_DIR && fs.existsSync(process.env.PORTABLE_EXECUTABLE_DIR)) {
    return process.env.PORTABLE_EXECUTABLE_DIR;
  }
  if (app.isPackaged) {
    return path.dirname(process.execPath);
  }
  return path.resolve(__dirname, '..');
}

const WORKSPACE_DIR = getWorkspaceDir();

// 统一配置目录定位（位于工作区 src/config/）
let CONFIG_DIR = path.join(WORKSPACE_DIR, 'src', 'config');
if (!fs.existsSync(CONFIG_DIR)) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  } catch (e) {
    CONFIG_DIR = path.join(app.getPath('userData'), 'config');
    if (!fs.existsSync(CONFIG_DIR)) {
      try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); } catch (err) {}
    }
  }
}

const HISTORY_FILE = path.join(WORKSPACE_DIR, 'last-project.json');
const SIGNING_CONFIG_FILE = path.join(CONFIG_DIR, 'signing-config.json');
const PACKAGE_CACHE_FILE = path.join(CONFIG_DIR, 'package-cache.json');
const PROJECT_PKG_MAP_FILE = path.join(CONFIG_DIR, 'project-package-map.json');

function normalizeProjectKey(projectDir) {
  if (!projectDir || typeof projectDir !== 'string') return '';
  return path.resolve(projectDir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function getProjectPackageCache(projectDir) {
  const key = normalizeProjectKey(projectDir);
  if (!key || !fs.existsSync(PROJECT_PKG_MAP_FILE)) return '';
  try {
    const map = JSON.parse(fs.readFileSync(PROJECT_PKG_MAP_FILE, 'utf8')) || {};
    return typeof map[key] === 'string' ? map[key].trim() : '';
  } catch (e) {
    return '';
  }
}

function saveProjectPackageCache(projectDir, packageName) {
  const key = normalizeProjectKey(projectDir);
  const cleanPkg = typeof packageName === 'string' ? packageName.trim() : '';
  if (!key || !cleanPkg) return;
  try {
    let map = {};
    if (fs.existsSync(PROJECT_PKG_MAP_FILE)) {
      map = JSON.parse(fs.readFileSync(PROJECT_PKG_MAP_FILE, 'utf8')) || {};
    }
    map[key] = cleanPkg;
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(PROJECT_PKG_MAP_FILE, JSON.stringify(map, null, 2), 'utf8');
  } catch (e) {
    console.error('[cache] 保存项目包名映射异常:', e);
  }
}

function readHBuilderXAndroidPackageName(projectDir) {
  if (!projectDir || !process.env.APPDATA) return '';
  try {
    const projectsRoot = path.join(process.env.APPDATA, 'HBuilder X', 'projects');
    if (!fs.existsSync(projectsRoot)) return '';
    const norm = path.resolve(projectDir).replace(/\\/g, '/').replace(/\/+$/, '');
    const upperDrive = norm.length > 1 && norm[1] === ':' ? norm[0].toUpperCase() + norm.slice(1) : norm;
    const candidates = Array.from(new Set([norm, upperDrive, norm.toLowerCase()]));
    for (const c of candidates) {
      const hash = crypto.createHash('md5').update(c).digest('hex');
      const settingPath = path.join(projectsRoot, hash, 'setting.json');
      if (fs.existsSync(settingPath)) {
        const cfg = JSON.parse(fs.readFileSync(settingPath, 'utf8'));
        const hxPkg = cfg?.appPack?.ANDROID_PACKNAME;
        if (typeof hxPkg === 'string' && hxPkg.trim()) {
          return hxPkg.trim();
        }
      }
    }
  } catch (e) {}
  return '';
}

function getAllPackageCache() {
  if (fs.existsSync(PACKAGE_CACHE_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(PACKAGE_CACHE_FILE, 'utf8')) || {};
    } catch (e) {}
  }
  return {};
}

function getPackageCache(pkg) {
  if (!pkg || typeof pkg !== 'string') return null;
  const all = getAllPackageCache();
  return all[pkg.trim()] || null;
}

function savePackageCache(pkg, data) {
  if (!pkg || typeof pkg !== 'string' || !pkg.trim()) return;
  try {
    const all = getAllPackageCache();
    const cleanPkg = pkg.trim();
    all[cleanPkg] = {
      ...(all[cleanPkg] || {}),
      ...data,
      updated_at: new Date().toISOString(),
    };
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(PACKAGE_CACHE_FILE, JSON.stringify(all, null, 2), 'utf8');
  } catch (e) {
    console.error('[cache] 保存包名配置缓存异常:', e);
  }
}

let SHELL_DIR = detectShellDir(WORKSPACE_DIR).path;
let UNIAPPX_SHELL_DIR = detectUniAppXShellDir(WORKSPACE_DIR).path;
let activeProjectDir = '';

// 初始化恢复历史工程
if (fs.existsSync(HISTORY_FILE)) {
  try {
    const h = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (h.lastProjectDir && fs.existsSync(h.lastProjectDir)) {
      activeProjectDir = h.lastProjectDir;
    }
  } catch (e) {}
}

function recordProjectDir(dir) {
  try {
    if (dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      activeProjectDir = dir;
      fs.writeFileSync(HISTORY_FILE, JSON.stringify({ lastProjectDir: dir }, null, 2), 'utf8');
    }
  } catch (e) {}
}

function resolveTargetDir(dir) {
  const tryDir = (d) => {
    if (!d || typeof d !== 'string') return null;
    const clean = d.trim().replace(/^["']|["']$/g, '');
    if (!clean) return null;
    const p = path.resolve(clean);
    try {
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return p;
    } catch (e) {}
    return null;
  };
  return tryDir(dir) || tryDir(activeProjectDir);
}

async function copyDirInto(targetDir, sourceDir) {
  if (fs.existsSync(targetDir)) {
    if (fs.promises.rm) await fs.promises.rm(targetDir, { recursive: true, force: true });
    else fs.rmSync(targetDir, { recursive: true, force: true });
  }
  await fs.promises.mkdir(targetDir, { recursive: true });
  if (fs.promises.cp) {
    await fs.promises.cp(sourceDir, targetDir, { recursive: true });
  } else {
    fs.cpSync(sourceDir, targetDir, { recursive: true });
  }
}

function escapeXml(value) {
  return String(value ?? '').replace(/[<>&'"]/g, (ch) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[ch]
  ));
}

// ── 签名与配置处理 ──────────────────────────────────────────────────
function getProjectSigningConfig(targetDir) {
  if (!targetDir) return null;
  const projectCertConfigFile = path.join(targetDir, 'config', 'signing-config.json');
  if (fs.existsSync(projectCertConfigFile)) {
    try {
      return JSON.parse(fs.readFileSync(projectCertConfigFile, 'utf8'));
    } catch (e) {}
  }
  return null;
}

function getSigningConfig(targetDir) {
  const emptyCfg = {
    storeFile: '',
    storePassword: '',
    keyAlias: '',
    keyPassword: '',
    sha1: '',
    isDefault: false,
  };
  const projectCfg = getProjectSigningConfig(targetDir);
  if (projectCfg) {
    return { ...emptyCfg, ...projectCfg };
  }
  if (fs.existsSync(SIGNING_CONFIG_FILE)) {
    try {
      return { ...emptyCfg, ...JSON.parse(fs.readFileSync(SIGNING_CONFIG_FILE, 'utf8')) };
    } catch (e) {}
  }
  return emptyCfg;
}

function saveSigningConfig(cfg) {
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(SIGNING_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {}
}

function resolveKeystorePath(storeFileName, targetDir, shellDirOverride = '') {
  const cleanName = storeFileName ? path.basename(storeFileName) : 'test.keystore';
  const activeShellDir = shellDirOverride || SHELL_DIR;
  const projectCertPath = targetDir ? path.join(targetDir, 'config', cleanName) : '';
  const configCertPath = path.join(CONFIG_DIR, cleanName);
  const shellCertPath = path.join(activeShellDir, 'app', cleanName);

  const syncToShells = (srcPath) => {
    const targets = Array.from(new Set([activeShellDir, SHELL_DIR, UNIAPPX_SHELL_DIR].filter(Boolean)));
    for (const sDir of targets) {
      try {
        const sAppDir = path.join(sDir, 'app');
        const dest = path.join(sAppDir, cleanName);
        if (fs.existsSync(sAppDir) && path.resolve(srcPath) !== path.resolve(dest)) {
          fs.copyFileSync(srcPath, dest);
        }
      } catch (e) {}
    }
  };

  if (projectCertPath && fs.existsSync(projectCertPath)) {
    syncToShells(projectCertPath);
    return projectCertPath;
  }

  if (fs.existsSync(configCertPath)) {
    syncToShells(configCertPath);
    return configCertPath;
  }

  if (fs.existsSync(shellCertPath)) {
    try {
      if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.copyFileSync(shellCertPath, configCertPath);
    } catch (e) {}
    syncToShells(shellCertPath);
    return shellCertPath;
  }

  if (storeFileName && path.isAbsolute(storeFileName) && fs.existsSync(storeFileName)) {
    syncToShells(storeFileName);
    return storeFileName;
  }

  return shellCertPath;
}

const KEYTOOL_CACHE = new Map();
const KEYTOOL_CACHE_TTL = 30 * 1000;
const KEYTOOL_TIMEOUT = 15 * 1000;

function keytoolCacheKey(filePath, password) {
  try {
    const st = fs.statSync(filePath);
    const pwHash = crypto.createHash('sha1').update(String(password ?? '')).digest('hex').slice(0, 16);
    return `${filePath}|${st.size}|${st.mtimeMs}|${pwHash}`;
  } catch (e) {
    return '';
  }
}

function extractSha1(storeFilePath, storePassword, options = {}) {
  try {
    if (!fs.existsSync(storeFilePath)) {
      return { ok: false, error: '证书文件不存在: ' + path.basename(storeFilePath), sha1: '' };
    }

    const cacheKey = options.noCache ? '' : keytoolCacheKey(storeFilePath, storePassword);
    if (cacheKey) {
      const hit = KEYTOOL_CACHE.get(cacheKey);
      if (hit && (Date.now() - hit.at) < KEYTOOL_CACHE_TTL) {
        return hit.value;
      }
    }

    const jdk = options.jdk || detectJdk();
    const keytoolCmd = jdk.keytoolPath ? `"${jdk.keytoolPath}"` : 'keytool';
    const certInfo = execSync(`${keytoolCmd} -J-Duser.language=en -list -v -keystore "${storeFilePath}" -storepass "${storePassword}"`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: KEYTOOL_TIMEOUT,
      maxBuffer: 8 * 1024 * 1024,
    });
    const sha1Match = certInfo.match(/SHA1:\s*([A-F0-9:]+)/i);
    const aliasMatch = certInfo.match(/(?:Alias name|Entry name|别名名称|条目名称|别名):\s*([^\r\n]+)/i);
    const value = {
      ok: true,
      sha1: sha1Match ? sha1Match[1].trim() : '',
      alias: aliasMatch ? aliasMatch[1].trim() : '',
      error: ''
    };

    if (cacheKey) {
      if (KEYTOOL_CACHE.size > 20) KEYTOOL_CACHE.clear();
      KEYTOOL_CACHE.set(cacheKey, { at: Date.now(), value });
    }
    return value;
  } catch (err) {
    if (err && (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT')) {
      return { ok: false, error: `证书读取超时（超过 ${KEYTOOL_TIMEOUT / 1000} 秒）`, sha1: '', alias: '' };
    }
    const msg = err.stderr ? err.stderr.toString() : err.message;
    return { ok: false, error: msg.includes('password') ? '密码错误或证书无法读取' : '证书格式错误或密码不匹配', sha1: '', alias: '' };
  }
}

function getCandidatePasswords() {
  const defaultPws = ['123456', 'android', '12345678', '123456789', 'admin', 'password', 'test', 'release'];
  try {
    if (fs.existsSync(SIGNING_CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(SIGNING_CONFIG_FILE, 'utf8'));
      if (cfg?.storePassword && !defaultPws.includes(cfg.storePassword)) {
        defaultPws.unshift(cfg.storePassword);
      }
    }
  } catch (e) {}
  return defaultPws;
}

function probeKeystore(storeFilePath, extraCandidates = []) {
  if (!fs.existsSync(storeFilePath)) {
    return { ok: false, error: '证书文件不存在: ' + path.basename(storeFilePath) };
  }

  const baseName = path.basename(storeFilePath, path.extname(storeFilePath));
  const defaultPws = getCandidatePasswords();

  const candidatePool = Array.from(new Set([
    ...extraCandidates.filter(Boolean),
    ...defaultPws,
    baseName,
    ''
  ]));

  const jdk = detectJdk();
  const keytoolCmd = jdk.keytoolPath ? `"${jdk.keytoolPath}"` : 'keytool';

  for (const pw of candidatePool) {
    try {
      const certInfo = execSync(`${keytoolCmd} -J-Duser.language=en -list -v -keystore "${storeFilePath}" -storepass "${pw}"`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
      });

      const sha1Match = certInfo.match(/SHA1:\s*([A-F0-9:]+)/i);
      const aliasMatch = certInfo.match(/(?:Alias name|Entry name|别名名称|条目名称|别名):\s*([^\r\n]+)/i);

      if (sha1Match || aliasMatch) {
        const sha1 = sha1Match ? sha1Match[1].trim() : '';
        const keyAlias = aliasMatch ? aliasMatch[1].trim() : '';
        return {
          ok: true,
          storePassword: pw,
          keyAlias,
          keyPassword: pw,
          sha1,
        };
      }
    } catch (err) {
      continue;
    }
  }

  return { ok: false, needPassword: true, error: '未能自动探测出密码' };
}

function updateGradleSigning(signingCfg, shellDirOverride = '') {
  if (!signingCfg?.storeFile) return;
  const targetShells = shellDirOverride
    ? [shellDirOverride]
    : Array.from(new Set([SHELL_DIR, UNIAPPX_SHELL_DIR].filter(Boolean)));

  const normalizedStoreFile = path.basename(signingCfg.storeFile).replace(/\\/g, '/');
  const newSigningBlock = `signingConfigs {
        debug {
            storeFile file('${normalizedStoreFile}')
            storePassword '${signingCfg.storePassword}'
            keyAlias '${signingCfg.keyAlias}'
            keyPassword '${signingCfg.keyPassword}'
        }
    }`;

  for (const sDir of targetShells) {
    const buildGradlePath = path.join(sDir, 'app/build.gradle');
    if (!fs.existsSync(buildGradlePath)) continue;
    try {
      let content = fs.readFileSync(buildGradlePath, 'utf8');
      content = content.replace(/signingConfigs\s*\{[\s\S]*?\}\s*(?=\r?\n\s*buildTypes)/m, () => newSigningBlock);
      fs.writeFileSync(buildGradlePath, content, 'utf8');
    } catch (e) {}
  }
}

// ── 工程类型识别（区分 uni-app / uni-app x / Vapor） ───────────────
function detectProjectType(projectDir) {
  const fallback = {
    isUniAppX: false,
    isVapor: false,
    projectType: 'uni-app',
    label: 'uni-app',
  };
  if (!projectDir || typeof projectDir !== 'string') return fallback;
  const resolved = path.resolve(projectDir);
  if (!fs.existsSync(resolved)) return fallback;

  const hasAppUvue =
    fs.existsSync(path.join(resolved, 'App.uvue')) ||
    fs.existsSync(path.join(resolved, 'src/App.uvue'));

  const manifestPath = findManifestPath(resolved);
  const manifestJson = manifestPath ? parseManifestJson(manifestPath) : null;
  let hasUniAppXNode = Boolean(manifestJson && Object.prototype.hasOwnProperty.call(manifestJson, 'uni-app-x'));

  if (!hasUniAppXNode && manifestPath && fs.existsSync(manifestPath)) {
    try {
      const raw = fs.readFileSync(manifestPath, 'utf8');
      if (raw.includes('"uni-app-x"')) hasUniAppXNode = true;
    } catch (e) {}
  }

  if (hasAppUvue || hasUniAppXNode) {
    const isVapor = Boolean(manifestJson?.['uni-app-x']?.vapor);
    return {
      isUniAppX: true,
      isVapor,
      projectType: isVapor ? 'uni-app-x-vapor' : 'uni-app-x',
      label: isVapor ? 'uni-app x (Vapor)' : 'uni-app x',
    };
  }

  return fallback;
}

function getActiveShellDir(projectDir) {
  const info = detectProjectType(projectDir);
  if (info.isUniAppX) {
    return UNIAPPX_SHELL_DIR || detectUniAppXShellDir(WORKSPACE_DIR).path;
  }
  return SHELL_DIR || detectShellDir(WORKSPACE_DIR).path;
}

function updateUniAppXAppId(shellDir, appid) {
  if (!shellDir || !appid) return false;
  const manifestXml = path.join(shellDir, 'uniappx/src/main/AndroidManifest.xml');
  if (!fs.existsSync(manifestXml)) return false;
  try {
    let xml = fs.readFileSync(manifestXml, 'utf8');
    if (/android:name="DCLOUD_UNI_APPID"/.test(xml)) {
      xml = xml.replace(
        /(android:name="DCLOUD_UNI_APPID"\s+android:value=")[^"]*(")/,
        `$1${escapeXml(appid)}$2`
      );
    } else {
      xml = xml.replace(
        /<\/application>/,
        `    <meta-data\n            android:name="DCLOUD_UNI_APPID"\n            android:value="${escapeXml(appid)}" />\n    </application>`
      );
    }
    fs.writeFileSync(manifestXml, xml, 'utf8');
    return true;
  } catch (e) {
    return false;
  }
}

// ── 工程辅助解析 ────────────────────────────────────────────────────
function isUniAppProject(projectDir) {
  if (!projectDir || typeof projectDir !== 'string') return false;
  const resolved = path.resolve(projectDir);
  if (!fs.existsSync(resolved)) return false;

  // 1. 检查是否存在 manifest.json (根目录或 src/ 目录下)
  const manifestCandidates = [
    path.join(resolved, 'manifest.json'),
    path.join(resolved, 'src/manifest.json'),
  ];
  for (const p of manifestCandidates) {
    if (fs.existsSync(p)) {
      try {
        const raw = fs.readFileSync(p, 'utf8');
        if (raw.includes('"appid"') || raw.includes('"app-plus"') || raw.includes('"uni-app-x"') || raw.includes('"app-android"') || raw.includes('"mp-') || raw.includes('"quickapp"') || raw.includes('"vueVersion"') || raw.includes('"uni-app"')) {
          return true;
        }
      } catch (e) {
        return true;
      }
    }
  }

  // 1.5 检查是否存在 uni-app x 入口文件 App.uvue
  if (
    fs.existsSync(path.join(resolved, 'App.uvue')) ||
    fs.existsSync(path.join(resolved, 'src/App.uvue'))
  ) {
    return true;
  }

  // 2. 检查是否存在 pages.json (根目录或 src/ 目录下)
  const pagesCandidates = [
    path.join(resolved, 'pages.json'),
    path.join(resolved, 'src/pages.json'),
  ];
  for (const p of pagesCandidates) {
    if (fs.existsSync(p)) return true;
  }

  // 3. 检查常见子目录结构 (如 apps/xxx, packages/xxx, client/xxx)
  const candidateSubDirs = ['apps', 'packages', 'client', 'app'];
  for (const sub of candidateSubDirs) {
    const subDirPath = path.join(resolved, sub);
    if (fs.existsSync(subDirPath) && fs.statSync(subDirPath).isDirectory()) {
      try {
        const subEntries = fs.readdirSync(subDirPath, { withFileTypes: true });
        for (const entry of subEntries) {
          if (entry.isDirectory()) {
            const p1 = path.join(subDirPath, entry.name, 'manifest.json');
            const p2 = path.join(subDirPath, entry.name, 'src/manifest.json');
            const p3 = path.join(subDirPath, entry.name, 'pages.json');
            const p4 = path.join(subDirPath, entry.name, 'src/pages.json');
            if (fs.existsSync(p1) || fs.existsSync(p2) || fs.existsSync(p3) || fs.existsSync(p4)) {
              return true;
            }
          }
        }
      } catch (e) {}
    }
  }

  return false;
}

function findManifestPath(projectDir) {
  if (!projectDir) return null;
  const resolved = path.resolve(projectDir);
  if (!fs.existsSync(resolved)) return null;

  const cliManifest = path.join(resolved, 'src/manifest.json');
  if (fs.existsSync(cliManifest)) return cliManifest;

  const hxManifest = path.join(resolved, 'manifest.json');
  if (fs.existsSync(hxManifest)) return hxManifest;

  const candidateSubDirs = ['apps', 'packages', 'client', 'app'];
  for (const sub of candidateSubDirs) {
    const subDirPath = path.join(resolved, sub);
    if (fs.existsSync(subDirPath) && fs.statSync(subDirPath).isDirectory()) {
      try {
        const subEntries = fs.readdirSync(subDirPath, { withFileTypes: true });
        for (const entry of subEntries) {
          if (entry.isDirectory()) {
            const p1 = path.join(subDirPath, entry.name, 'src/manifest.json');
            if (fs.existsSync(p1)) return p1;
            const p2 = path.join(subDirPath, entry.name, 'manifest.json');
            if (fs.existsSync(p2)) return p2;
          }
        }
      } catch (e) {}
    }
  }

  return null;
}

function detectShellPackageName() {
  if (!SHELL_DIR) return '';
  const gradlePath = path.join(SHELL_DIR, 'app/build.gradle');
  if (fs.existsSync(gradlePath)) {
    try {
      const content = fs.readFileSync(gradlePath, 'utf8');
      const appIdMatch = content.match(/applicationId\s+["']([^"']+)["']/);
      if (appIdMatch && appIdMatch[1]) return appIdMatch[1];
      const namespaceMatch = content.match(/namespace\s+["']([^"']+)["']/);
      if (namespaceMatch && namespaceMatch[1]) return namespaceMatch[1];
    } catch (e) {}
  }
  const manifestXml = path.join(SHELL_DIR, 'app/src/main/AndroidManifest.xml');
  if (fs.existsSync(manifestXml)) {
    try {
      const xml = fs.readFileSync(manifestXml, 'utf8');
      const pkgMatch = xml.match(/package="([^"]+)"/);
      if (pkgMatch && pkgMatch[1]) return pkgMatch[1];
    } catch (e) {}
  }
  return '';
}

function updateShellPackageName(packageName, shellDirOverride = '') {
  if (!packageName || typeof packageName !== 'string') return;
  const cleanPkg = packageName.trim();
  if (!cleanPkg) return;

  const shellDir = shellDirOverride || SHELL_DIR || detectShellDir(WORKSPACE_DIR).path;
  if (!shellDir) return;

  const gradlePath = path.join(shellDir, 'app/build.gradle');
  if (fs.existsSync(gradlePath)) {
    try {
      let content = fs.readFileSync(gradlePath, 'utf8');
      content = content.replace(/applicationId\s+["'][^"']+["']/, `applicationId "${cleanPkg}"`);
      fs.writeFileSync(gradlePath, content, 'utf8');
    } catch (e) {}
  }

  const manifestXml = path.join(shellDir, 'app/src/main/AndroidManifest.xml');
  if (fs.existsSync(manifestXml)) {
    try {
      let xml = fs.readFileSync(manifestXml, 'utf8');
      // AGP 8+ 严格禁止在 AndroidManifest.xml 根节点声明 package 属性，包名由 build.gradle 中的 applicationId 接管
      xml = xml.replace(/\s+package="[^"]*"/g, '');
      fs.writeFileSync(manifestXml, xml, 'utf8');
    } catch (e) {}
  }
}

function syncPackageNameToManifest(projectDir, newPackageName) {
  if (!projectDir || !newPackageName || typeof newPackageName !== 'string') return false;
  const cleanPkg = newPackageName.trim();
  if (!cleanPkg) return false;

  // uni-app x 官方规范不在 manifest.json 存 Android 包名，避免污染源码
  if (detectProjectType(projectDir).isUniAppX) return false;

  const manifestPath = findManifestPath(projectDir);
  if (!manifestPath || !fs.existsSync(manifestPath)) return false;

  try {
    let raw = fs.readFileSync(manifestPath, 'utf8');

    // 1. 如果已有 packagename / packageName / package 键，直接精准替换
    const pkgRegex = /"(packagename|packageName|package)"\s*:\s*"[^"]*"/i;
    if (pkgRegex.test(raw)) {
      raw = raw.replace(pkgRegex, `"packagename": "${cleanPkg}"`);
      fs.writeFileSync(manifestPath, raw, 'utf8');
      return true;
    }

    // 2. 如果已有 android 节点，在内部插入 packagename
    const androidRegex = /("android"\s*:\s*\{)/;
    if (androidRegex.test(raw)) {
      raw = raw.replace(androidRegex, `$1\n                "packagename": "${cleanPkg}",`);
      fs.writeFileSync(manifestPath, raw, 'utf8');
      return true;
    }

    // 3. 如果已有 distribute 节点，在内部插入 android 块
    const distRegex = /("distribute"\s*:\s*\{)/;
    if (distRegex.test(raw)) {
      raw = raw.replace(distRegex, `$1\n            "android": {\n                "packagename": "${cleanPkg}"\n            },`);
      fs.writeFileSync(manifestPath, raw, 'utf8');
      return true;
    }

    // 4. 如果已有 app-plus 节点，在内部插入 distribute 块
    const appPlusRegex = /("app-plus"\s*:\s*\{)/;
    if (appPlusRegex.test(raw)) {
      raw = raw.replace(appPlusRegex, `$1\n        "distribute": {\n            "android": {\n                "packagename": "${cleanPkg}"\n            }\n        },`);
      fs.writeFileSync(manifestPath, raw, 'utf8');
      return true;
    }

    // 5. 尝试标准 JSON 解析保底改写
    try {
      const parsed = JSON.parse(raw);
      if (!parsed['app-plus']) parsed['app-plus'] = {};
      if (!parsed['app-plus'].distribute) parsed['app-plus'].distribute = {};
      if (!parsed['app-plus'].distribute.android) parsed['app-plus'].distribute.android = {};
      parsed['app-plus'].distribute.android.packagename = cleanPkg;
      fs.writeFileSync(manifestPath, JSON.stringify(parsed, null, 2), 'utf8');
      return true;
    } catch (e) {
      return false;
    }
  } catch (err) {
    console.error('syncPackageNameToManifest error:', err);
    return false;
  }
}

function findProjectIconPath(projectDir) {
  if (!projectDir) return null;
  const resolvedDir = path.resolve(projectDir);
  if (!fs.existsSync(resolvedDir)) return null;

  const manifestPath = findManifestPath(resolvedDir);
  if (manifestPath && fs.existsSync(manifestPath)) {
    const json = parseManifestJson(manifestPath);
    if (json) {
      const androidIcons =
        json?.['app-plus']?.distribute?.icons?.android ||
        json?.['app-android']?.distribute?.icons ||
        json?.app?.distribute?.icons?.android;
      if (androidIcons && typeof androidIcons === 'object') {
        const iconDensities = ['xxxhdpi', 'xxhdpi', 'xhdpi', 'hdpi', 'mdpi', 'ldpi'];
        for (const density of iconDensities) {
          const iconRelPath = androidIcons?.[density];
          if (iconRelPath && typeof iconRelPath === 'string') {
            const cleanRel = iconRelPath.replace(/^[/\\]+/, '');
            const candidateFromRoot = path.join(resolvedDir, cleanRel);
            if (fs.existsSync(candidateFromRoot)) return candidateFromRoot;
            const candidateFromManifestDir = path.join(path.dirname(manifestPath), cleanRel);
            if (fs.existsSync(candidateFromManifestDir)) return candidateFromManifestDir;
          }
        }
      }
    }
  }

  const commonRelativePaths = [
    'src/static/logo.png',
    'static/logo.png',
    'src/static/icon.png',
    'static/icon.png',
    'unpackage/res/icons/144x144.png',
    'unpackage/res/icons/192x192.png',
    'unpackage/res/icons/96x96.png',
    'unpackage/res/icons/72x72.png',
    'src/static/logo.jpg',
    'static/logo.jpg',
  ];

  for (const rel of commonRelativePaths) {
    const fullPath = path.join(resolvedDir, rel);
    if (fs.existsSync(fullPath)) return fullPath;
  }

  return null;
}

function applyFastSplashScreen(projectDir) {
  if (detectProjectType(projectDir).isUniAppX) return true;
  const manifestPath = findManifestPath(projectDir);
  if (!manifestPath || !fs.existsSync(manifestPath)) return false;
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const splashBody = `{\n        "alwaysShowBeforeRender": false,\n        "waiting": false,\n        "autoclose": true,\n        "delay": 0\n    }`;

    let next = null;
    if (raw.includes('"splashscreen"')) {
      const range = findObjectRange(raw, 'splashscreen');
      if (range) next = raw.slice(0, range.start) + splashBody + raw.slice(range.end + 1);
    } else if (raw.includes('"app-plus"')) {
      const range = findObjectRange(raw, 'app-plus');
      if (range) {
        next = raw.slice(0, range.start + 1) + `\n    "splashscreen": ${splashBody},` + raw.slice(range.start + 1);
      }
    }

    if (next === null || next === raw) return true;
    fs.writeFileSync(manifestPath, next, 'utf8');
    return true;
  } catch (e) {
    return false;
  }
}

function cleanStretchedSplash() {
  const splashFiles = [
    path.join(SHELL_DIR, 'app/src/main/res/drawable/splash.png'),
    path.join(SHELL_DIR, 'app/src/main/res/drawable-xxhdpi/splash.png'),
  ];
  for (const sf of splashFiles) {
    if (fs.existsSync(sf)) {
      try { fs.unlinkSync(sf); } catch (e) {}
    }
  }
}

function findSourceDist(projectDir, appid, projectTypeInfo = null) {
  const typeInfo = projectTypeInfo || detectProjectType(projectDir);
  const candidates = [];

  if (typeInfo.isUniAppX) {
    if (appid) {
      candidates.push(path.join(projectDir, 'unpackage/resources/app-android', appid, 'www'));
      candidates.push(path.join(projectDir, 'unpackage/resources/app-android', appid));
      candidates.push(path.join(projectDir, 'unpackage/resources', appid, 'www'));
      candidates.push(path.join(projectDir, 'unpackage/resources', appid));
    }
    const androidResourcesDir = path.join(projectDir, 'unpackage/resources/app-android');
    if (fs.existsSync(androidResourcesDir)) {
      try {
        const subDirs = fs.readdirSync(androidResourcesDir, { withFileTypes: true });
        for (const sub of subDirs) {
          if (sub.isDirectory() && sub.name !== 'uniappx' && sub.name !== 'uni_modules') {
            const possibleWww = path.join(androidResourcesDir, sub.name, 'www');
            if (fs.existsSync(possibleWww) && !candidates.includes(possibleWww)) {
              candidates.push(possibleWww);
            }
          }
        }
      } catch (e) {}
    }
    candidates.push(
      path.join(projectDir, 'unpackage/dist/build/app-android'),
      path.join(projectDir, 'dist/build/app-android'),
      path.join(projectDir, 'unpackage/dist/dev/app-android'),
      path.join(projectDir, 'dist/dev/app-android')
    );
  }

  if (appid) {
    candidates.push(path.join(projectDir, 'unpackage/resources', appid, 'www'));
    candidates.push(path.join(projectDir, 'unpackage/resources', appid));
  }
  const resourcesDir = path.join(projectDir, 'unpackage/resources');
  if (fs.existsSync(resourcesDir)) {
    try {
      const subDirs = fs.readdirSync(resourcesDir, { withFileTypes: true });
      for (const sub of subDirs) {
        if (sub.isDirectory() && sub.name !== 'app-android') {
          const possibleWww = path.join(resourcesDir, sub.name, 'www');
          if (fs.existsSync(possibleWww) && !candidates.includes(possibleWww)) {
            candidates.push(possibleWww);
          }
        }
      }
    } catch (e) {}
  }

  candidates.push(
    path.join(projectDir, 'dist/build/app-plus'),
    path.join(projectDir, 'dist/build/app'),
    path.join(projectDir, 'dist/build/app-android'),
    path.join(projectDir, 'unpackage/dist/build/app-plus'),
    path.join(projectDir, 'unpackage/dist/build/app'),
    path.join(projectDir, 'www')
  );

  if (
    fs.existsSync(path.join(projectDir, 'manifest.json')) &&
    fs.existsSync(path.join(projectDir, 'index.html')) &&
    !fs.existsSync(path.join(projectDir, 'pages.json'))
  ) {
    candidates.push(projectDir);
  }

  const isValidDist = (dir) => {
    if (!dir || !fs.existsSync(dir)) return false;
    return (
      fs.existsSync(path.join(dir, 'manifest.json')) ||
      fs.existsSync(path.join(dir, 'app-service.js')) ||
      fs.existsSync(path.join(dir, 'app-config.js')) ||
      fs.existsSync(path.join(dir, 'bytes')) ||
      fs.existsSync(path.join(dir, 'index.html'))
    );
  };

  for (const c of candidates) {
    if (isValidDist(c)) return c;
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0] || path.join(projectDir, typeInfo.isUniAppX ? 'unpackage/dist/build/app-android' : 'dist/build/app-plus');
}

function detectCliBuildScript(projectDir) {
  const pkgPath = path.join(projectDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;

  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    return null;
  }

  const scripts = pkg.scripts || {};
  const scriptPriorities = ['build:app-plus', 'build:app', 'build:app-android'];
  let matchedScript = null;

  for (const s of scriptPriorities) {
    if (scripts[s]) {
      matchedScript = s;
      break;
    }
  }

  if (!matchedScript && scripts['build']) {
    const buildCmd = scripts['build'];
    if (typeof buildCmd === 'string' && (buildCmd.includes('app') || buildCmd.includes('uni-build'))) {
      matchedScript = 'build';
    }
  }

  if (!matchedScript) return null;

  const isWin = process.platform === 'win32';
  if (fs.existsSync(path.join(projectDir, 'pnpm-lock.yaml'))) {
    return { bin: isWin ? 'pnpm.cmd' : 'pnpm', args: [matchedScript], scriptName: matchedScript };
  }
  if (fs.existsSync(path.join(projectDir, 'yarn.lock'))) {
    return { bin: isWin ? 'yarn.cmd' : 'yarn', args: [matchedScript], scriptName: matchedScript };
  }
  return { bin: isWin ? 'npm.cmd' : 'npm', args: ['run', matchedScript], scriptName: matchedScript };
}

function findHBuilderXCli() {
  if (process.env.HBUILDERX_CLI && fs.existsSync(process.env.HBUILDERX_CLI)) {
    return process.env.HBUILDERX_CLI;
  }
  if (process.env.HX_CLI && fs.existsSync(process.env.HX_CLI)) {
    return process.env.HX_CLI;
  }

  // 从 HBuilder X 本地用户配置文件中动态嗅探安装路径
  const appData = process.env.APPDATA;
  if (appData) {
    const iniPath = path.join(appData, 'HBuilder X/HBuilder X.ini');
    if (fs.existsSync(iniPath)) {
      try {
        const content = fs.readFileSync(iniPath, 'utf8');
        const m = content.match(/([a-zA-Z]:\/[^;\r\n]*\/HBuilderX)\//i);
        if (m && m[1]) {
          const candidate = path.join(m[1].replace(/\//g, path.sep), 'cli.exe');
          if (fs.existsSync(candidate)) return candidate;
        }
      } catch (e) {}
    }
  }

  const defaultPaths = [
    'D:\\soft\\HBuilderX\\cli.exe',
    'C:\\soft\\HBuilderX\\cli.exe',
    'E:\\soft\\HBuilderX\\cli.exe',
    'C:\\Program Files\\HBuilderX\\cli.exe',
    'C:\\Program Files (x86)\\HBuilderX\\cli.exe',
    'D:\\HBuilderX\\cli.exe',
    'D:\\Program Files\\HBuilderX\\cli.exe',
    'D:\\Program Files (x86)\\HBuilderX\\cli.exe',
    'E:\\HBuilderX\\cli.exe',
    'E:\\Program Files\\HBuilderX\\cli.exe',
    'C:\\HBuilderX\\cli.exe',
  ];
  for (const p of defaultPaths) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function determineBuildStrategy(projectDir, appid) {
  const existingDist = findSourceDist(projectDir, appid);
  const hasExistingDist = Boolean(existingDist && fs.existsSync(existingDist));

  // 1. 优先检查是否有 CLI 构建脚本并重新构建
  const cliCmd = detectCliBuildScript(projectDir);
  if (cliCmd) {
    return { mode: 'CLI', ...cliCmd };
  }

  // 2. 检测 HBuilderX 本地 CLI，执行静默打包构建导出
  const hxCli = findHBuilderXCli();
  if (hxCli) {
    return {
      mode: 'HX_CLI',
      bin: hxCli,
      args: ['publish', 'app', '--type', 'appResource', '--project', projectDir],
    };
  }

  // 3. 无可用构建脚本时，若有已存在的离线资源包则兜底复用
  if (hasExistingDist) {
    return {
      mode: 'SKIP_AUTO',
      distPath: existingDist,
      message: `未检测到前端构建脚本，自动使用已有离线资源: ${existingDist}`,
    };
  }

  // 4. 均不满足
  return {
    mode: 'UNSUPPORTED',
    message: '未检测到可用前端构建脚本 (如 build:app) 或离线资源。\n建议在 HBuilderX 中点击【发行】->【原生App-本地打包】->【生成本地打包App资源】，或在 package.json 中配置构建脚本。',
  };
}

// ── 构建互斥锁 ──────────────────────────────────────────────────────
let ACTIVE_BUILD = null;
const BUILD_MAX_MS = 60 * 60 * 1000;

function isBuildBusy() {
  if (!ACTIVE_BUILD) return false;
  if (Date.now() - ACTIVE_BUILD.startedAt > BUILD_MAX_MS) {
    ACTIVE_BUILD = null;
    return false;
  }
  return true;
}

function packDirToWgt(sourceDir, wgtTargetPath) {
  if (!sourceDir || !fs.existsSync(sourceDir)) {
    throw new Error(`未找到待打包资源目录: ${sourceDir}`);
  }
  const destDir = path.dirname(wgtTargetPath);
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  if (fs.existsSync(wgtTargetPath)) fs.unlinkSync(wgtTargetPath);

  const tempZip = `${wgtTargetPath}.tmp.zip`;
  if (fs.existsSync(tempZip)) fs.unlinkSync(tempZip);

  if (process.platform === 'win32') {
    const escapedSrc = sourceDir.replace(/'/g, "''");
    const escapedZip = tempZip.replace(/'/g, "''");
    execSync(
      `powershell -NoProfile -Command "Compress-Archive -Path '${escapedSrc}\\*' -DestinationPath '${escapedZip}' -Force"`,
      { stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000 }
    );
  } else {
    execSync(`zip -r "${tempZip}" .`, { cwd: sourceDir, stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000 });
  }

  if (!fs.existsSync(tempZip)) {
    throw new Error('WGT 压缩归档失败，未生成输出文件');
  }
  fs.renameSync(tempZip, wgtTargetPath);
}

// ── 打包流水线执行 ──────────────────────────────────────────────────
async function runBuildPipeline(sender, params) {
  const sendLog = (text, type = 'normal') => {
    try {
      sender.send('build-log', { text, type });
    } catch (e) {}
  };

  const targetDir = resolveTargetDir(params?.project_dir);
  if (!targetDir) {
    sendLog('❌ 未找到有效的 uni-app 项目目录\n', 'err');
    sender.send('build-done', { success: false, message: '无效的目标目录' });
    ACTIVE_BUILD = null;
    return;
  }
  recordProjectDir(targetDir);

  const isWgt = Boolean(params?.pack_type === 'wgt' || params?.packType === 'wgt');

  const packageName = (params?.package_name || '').trim();
  if (!isWgt && !packageName) {
    sendLog('❌ 未设置应用包名 (PackageName)，打包已终止\n', 'err');
    sender.send('build-done', { success: false, message: '请先设置应用包名再进行打包' });
    ACTIVE_BUILD = null;
    return;
  }

  let appName = params?.app_name || 'uni-app应用';
  let version = '1.0.0';
  let appid = params?.app_id || '__UNI__CUSTOM';

  const manifestPath = findManifestPath(targetDir);
  if (manifestPath && fs.existsSync(manifestPath)) {
    const json = parseManifestJson(manifestPath);
    if (json?.name) appName = json.name.trim();
    if (json?.versionName) version = json.versionName.trim();
    if (json?.appid) appid = json.appid.trim();
  }

  const projectTypeInfo = detectProjectType(targetDir);
  const isUniAppX = projectTypeInfo.isUniAppX;
  const isVapor = projectTypeInfo.isVapor;

  // ── WGT 热更新包专属流水线（免 Gradle、免证书、不触碰原生壳） ──
  if (isWgt) {
    if (isUniAppX && !isVapor) {
      const msg = 'uni-app x 仅 Vapor 蒸汽模式支持制作 WGT 热更新包';
      sendLog(`❌ ${msg}\n`, 'err');
      ACTIVE_BUILD = null;
      sender.send('build-done', { success: false, message: msg });
      return;
    }

    let finalWgtName = (params?.apk_name || '').trim();
    if (!finalWgtName) finalWgtName = `${appName}_v${version}.wgt`;
    if (finalWgtName.toLowerCase().endsWith('.apk')) {
      finalWgtName = finalWgtName.replace(/\.apk$/i, '.wgt');
    } else if (!finalWgtName.toLowerCase().endsWith('.wgt')) {
      finalWgtName += '.wgt';
    }

    const distDir = path.join(targetDir, 'dist');
    if (!fs.existsSync(distDir)) fs.mkdirSync(distDir, { recursive: true });
    const wgtTarget = path.join(distDir, finalWgtName);

    const emitWgtDone = (ok, message) => {
      ACTIVE_BUILD = null;
      const payload = ok
        ? {
            success: true,
            is_wgt: true,
            is_custom_base: false,
            project_type: projectTypeInfo.projectType,
            apk_name: finalWgtName,
            apk_path: wgtTarget,
            message,
          }
        : { success: false, message };
      try { sender.send('build-done', payload); } catch (e) {}
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && mainWindow.webContents !== sender) {
        try { mainWindow.webContents.send('build-done', payload); } catch (e) {}
      }
    };

    sendLog('==================================================\n', 'info');
    sendLog(`🎯 目标工程目录: ${targetDir}\n`, 'info');
    sendLog(`🧩 工程类型: ${projectTypeInfo.label}\n`, 'info');
    sendLog(`📱 应用信息: ${appName} (v${version}, ${appid})\n`, 'info');
    sendLog(`⚙️ 构建模式: 🔥 WGT 热更新包 (${finalWgtName})\n`, 'info');
    sendLog('==================================================\n', 'info');

    const runHxCliWgt = (onFallback) => {
      const hxCli = findHBuilderXCli();
      if (!hxCli) {
        if (onFallback) return onFallback('未检测到 HBuilderX CLI');
        const msg = 'uni-app x (Vapor) 制作 WGT 需依赖 HBuilderX CLI，请确认已安装 HBuilderX 5.31+';
        sendLog(`❌ ${msg}\n`, 'err');
        emitWgtDone(false, msg);
        return;
      }

      const args = ['publish', 'app', '--type', 'wgt', '--project', targetDir, '--name', finalWgtName, '--path', distDir];
      sendLog(`🔨 唤起 HBuilderX CLI 生成 WGT: ${hxCli} ${args.join(' ')}\n`, 'info');
      const proc = spawn(hxCli, args, { cwd: targetDir, shell: true, env: { ...process.env } });
      proc.stdout.on('data', (d) => sendLog(d.toString()));
      proc.stderr.on('data', (d) => sendLog(d.toString(), 'err'));
      proc.on('error', (e) => {
        if (onFallback) return onFallback(e.message);
        sendLog(`\n❌ 启动 HBuilderX CLI 失败: ${e.message}\n`, 'err');
        emitWgtDone(false, e.message);
      });
      proc.on('close', (code) => {
        if (code === 0 && fs.existsSync(wgtTarget)) {
          sendLog(`\n✅ WGT 热更新包已输出: ${wgtTarget}\n`, 'info');
          emitWgtDone(true, `🎉 WGT 热更新包打包成功！已输出至 dist/${finalWgtName}`);
          return;
        }
        if (onFallback) return onFallback(`HBuilderX CLI 退出码 ${code}`);
        sendLog(`\n❌ WGT 打包失败 (exit ${code})\n`, 'err');
        emitWgtDone(false, `WGT 打包失败 (exit ${code})`);
      });
    };

    if (isUniAppX) {
      // uni-app x Vapor WGT 为官方 zstd 格式，统一通过 HBuilderX CLI 生成
      runHxCliWgt(null);
      return;
    }

    // 传统 uni-app：优先 CLI 构建后压缩，其次 HBuilderX CLI，最后兜底复用已有离线资源压缩
    const finishZipWgt = (distPath) => {
      try {
        const src = distPath || findSourceDist(targetDir, appid, projectTypeInfo);
        sendLog(`📦 正在压缩打包 WGT 热更新包: ${src} -> ${wgtTarget}\n`, 'info');
        packDirToWgt(src, wgtTarget);
        sendLog(`✅ WGT 热更新包已输出: ${wgtTarget}\n`, 'info');
        emitWgtDone(true, `🎉 WGT 热更新包打包成功！已输出至 dist/${finalWgtName}`);
      } catch (e) {
        sendLog(`\n❌ WGT 压缩失败: ${e.message}\n`, 'err');
        emitWgtDone(false, e.message);
      }
    };

    const strategy = determineBuildStrategy(targetDir, appid);
    if (strategy.mode === 'CLI') {
      sendLog(`⚙️ 执行前端构建命令 (${strategy.scriptName}): ${strategy.bin} ${strategy.args.join(' ')}\n`);
      const proc = spawn(strategy.bin, strategy.args, { cwd: targetDir, shell: true, env: { ...process.env } });
      proc.stdout.on('data', (d) => sendLog(d.toString()));
      proc.stderr.on('data', (d) => sendLog(d.toString(), 'err'));
      proc.on('error', (e) => {
        sendLog(`\n❌ 启动前端构建失败: ${e.message}\n`, 'err');
        emitWgtDone(false, e.message);
      });
      proc.on('close', (code) => {
        if (code !== 0) {
          sendLog(`\n❌ 前端构建失败，退出码: ${code}\n`, 'err');
          emitWgtDone(false, `前端构建失败 (exit ${code})`);
          return;
        }
        finishZipWgt();
      });
      return;
    }

    if (strategy.mode === 'HX_CLI') {
      runHxCliWgt((reason) => {
        const fallbackDist = findSourceDist(targetDir, appid, projectTypeInfo);
        if (fallbackDist && fs.existsSync(fallbackDist)) {
          sendLog(`\n⚠️ ${reason}，检测到本地已有前端产物，自动降级压缩为 WGT...\n`, 'info');
          finishZipWgt(fallbackDist);
        } else {
          sendLog(`\n❌ WGT 打包失败: ${reason}\n`, 'err');
          emitWgtDone(false, `WGT 打包失败: ${reason}`);
        }
      });
      return;
    }

    if (strategy.mode === 'SKIP_AUTO') {
      sendLog(`💡 ${strategy.message}\n`, 'info');
      finishZipWgt(strategy.distPath);
      return;
    }

    sendLog(`\n❌ ${strategy.message}\n`, 'err');
    emitWgtDone(false, strategy.message);
    return;
  }
  const customBaseApkName = isUniAppX && isVapor ? 'android_debug_vapor.apk' : 'android_debug.apk';

  const isCustomBase = Boolean(
    params?.pack_type === 'custom_base' ||
    params?.packType === 'custom_base' ||
    params?.apk_name === 'android_debug.apk' ||
    params?.apk_name === 'android_debug_vapor.apk' ||
    (params?.apk_name && /android_debug(_vapor)?\.apk$/i.test(params.apk_name))
  );
  const packModeText = isCustomBase
    ? `🛠️ 自定义基座 (${customBaseApkName})`
    : '📦 正式包 (Release APK)';

  let finalApkName = (params?.apk_name || '').trim();
  if (isCustomBase) {
    finalApkName = customBaseApkName;
  } else {
    if (!finalApkName) {
      const rcPath = path.join(targetDir, 'scripts/.packrc.json');
      if (fs.existsSync(rcPath)) {
        try {
          const rc = JSON.parse(fs.readFileSync(rcPath, 'utf8'));
          if (rc.apkName) finalApkName = rc.apkName.trim();
        } catch (e) {}
      }
    }
    if (!finalApkName) finalApkName = `${appName}_v${version}.apk`;
    if (!finalApkName.toLowerCase().endsWith('.apk')) finalApkName += '.apk';
  }

  sendLog('==================================================\n', 'info');
  sendLog(`🎯 目标工程目录: ${targetDir}\n`, 'info');
  sendLog(`🧩 工程类型: ${projectTypeInfo.label}\n`, 'info');
  sendLog(`📱 应用信息: ${appName} (v${version}, ${appid})\n`, 'info');
  sendLog(`⚙️ 构建模式: ${packModeText}\n`, 'info');
  sendLog(
    isCustomBase
      ? '🚀 [Step 1/4] 准备基座调试运行环境与离线资源...\n'
      : (isUniAppX
        ? '🚀 [Step 1/4] 准备前端 app-android (uni-app x) 离线资源...\n'
        : '🚀 [Step 1/4] 准备前端 app-plus 离线资源...\n'),
    'info'
  );
  sendLog('==================================================\n', 'info');

  const executeShellSteps = async (customSourceDist = null) => {
    const currentEnv = detectAllEnv(WORKSPACE_DIR);
    SHELL_DIR = currentEnv.shell.path;
    UNIAPPX_SHELL_DIR = currentEnv.uniappxShell.path;
    const activeShellDir = isUniAppX ? UNIAPPX_SHELL_DIR : SHELL_DIR;
    const activeShellOk = isUniAppX ? currentEnv.uniappxShell.ok : currentEnv.shell.ok;

    if (!activeShellOk) {
      sendLog(`\n❌ ${isUniAppX ? 'uni-app x ' : ''}宿主壳工程不存在: ${activeShellDir}\n`, 'err');
      ACTIVE_BUILD = null;
      sender.send('build-done', {
        success: false,
        message: isUniAppX ? 'uni-app x 宿主壳工程不存在' : '壳工程不存在',
      });
      return;
    }

    if (isUniAppX && !currentEnv.uniappxAar.ok) {
      sendLog(`\n❌ uni-app x 壳工程缺少核心 AAR 依赖: ${currentEnv.uniappxAar.path}\n`, 'err');
      ACTIVE_BUILD = null;
      sender.send('build-done', { success: false, message: 'uni-app x 核心 AAR 依赖缺失' });
      return;
    }

    sendLog('\n==================================================\n', 'info');
    sendLog(`📂 [Step 2/4] 同步编译资源到 ${isUniAppX ? 'uni-app x ' : ''}Android 壳工程...\n`, 'info');
    sendLog('==================================================\n', 'info');

    const appsBaseDir = isUniAppX
      ? path.join(activeShellDir, 'uniappx/src/main/assets/apps')
      : path.join(activeShellDir, 'app/src/main/assets/apps');
    const targetAppDir = path.join(appsBaseDir, appid, 'www');

    // uni-app x 清理旧 appid 残留目录，避免多项目资源叠加导致 APK 体积膨胀
    if (isUniAppX && fs.existsSync(appsBaseDir)) {
      try {
        const entries = fs.readdirSync(appsBaseDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && entry.name !== appid) {
            const oldDir = path.join(appsBaseDir, entry.name);
            if (fs.promises.rm) await fs.promises.rm(oldDir, { recursive: true, force: true });
            else fs.rmSync(oldDir, { recursive: true, force: true });
          }
        }
      } catch (e) {}
    }

    if (customSourceDist === '__MINIMAL_BASE__') {
      try {
        if (!fs.existsSync(targetAppDir)) fs.mkdirSync(targetAppDir, { recursive: true });
        const mfPath = findManifestPath(targetDir);
        if (mfPath && fs.existsSync(mfPath)) {
          fs.copyFileSync(mfPath, path.join(targetAppDir, 'manifest.json'));
        } else {
          fs.writeFileSync(path.join(targetAppDir, 'manifest.json'), JSON.stringify({ id: appid, name: appName }), 'utf8');
        }
        sendLog(`📄 基座骨架配置已同步: ${path.join(targetAppDir, 'manifest.json')}\n`);
      } catch (e) {
        sendLog(`\n❌ 基座极简资源生成失败: ${e.message}\n`, 'err');
        ACTIVE_BUILD = null;
        sender.send('build-done', { success: false, message: e.message });
        return;
      }
    } else {
      const sourceDist = customSourceDist || findSourceDist(targetDir, appid, projectTypeInfo);
      if (!fs.existsSync(sourceDist)) {
        sendLog(`\n❌ 未找到前端构建产出目录: ${sourceDist}\n`, 'err');
        ACTIVE_BUILD = null;
        sender.send('build-done', { success: false, message: '未找到前端产物目录' });
        return;
      }

      try {
        await copyDirInto(targetAppDir, sourceDist);
      } catch (e) {
        sendLog(`\n❌ 资源同步失败: ${e.message}\n`, 'err');
        ACTIVE_BUILD = null;
        sender.send('build-done', { success: false, message: e.message });
        return;
      }
    }

    if (isUniAppX) {
      updateUniAppXAppId(activeShellDir, appid);
      sendLog(`✅ uni-app x 资源与 DCLOUD_UNI_APPID (${appid}) 已同步: ${targetAppDir}\n`);

      // 确保 www/manifest.json 中的 id 与 DCLOUD_UNI_APPID 一致（防止 manifest.appid 为空导致运行时找不到入口）
      const targetManifest = path.join(targetAppDir, 'manifest.json');
      if (fs.existsSync(targetManifest)) {
        try {
          const mfObj = parseManifestJson(targetManifest);
          if (mfObj && (!mfObj.id || mfObj.id !== appid)) {
            mfObj.id = appid;
            fs.writeFileSync(targetManifest, JSON.stringify(mfObj, null, 2), 'utf8');
          }
        } catch (e) {}
      }
    } else {
      const controlXmlPath = path.join(activeShellDir, 'app/src/main/assets/data/dcloud_control.xml');
      fs.writeFileSync(controlXmlPath, `<HBuilder>\n<apps>\n    <app appid="${appid}" appver=""/>\n</apps>\n</HBuilder>\n`);
      sendLog(`✅ 资源同步完成: ${targetAppDir}\n`);

      const targetManifest = path.join(targetAppDir, 'manifest.json');
      if (fs.existsSync(targetManifest)) {
        try {
          let mfRaw = fs.readFileSync(targetManifest, 'utf8');
          mfRaw = mfRaw.replace(/"autoclose"\s*:\s*false/g, '"autoclose":true');
          fs.writeFileSync(targetManifest, mfRaw, 'utf8');
        } catch (e) {}
      }
    }

    const stringsXmlPath = path.join(activeShellDir, 'app/src/main/res/values/strings.xml');
    if (fs.existsSync(stringsXmlPath)) {
      fs.writeFileSync(
        stringsXmlPath,
        `<resources>\n    <string name="app_name">${escapeXml(appName)}</string>\n</resources>\n`,
        'utf8'
      );
      sendLog(`🏷️ 原生应用名称已同步至 strings.xml: "${appName}"\n`);
    }

    if (!isUniAppX) {
      cleanStretchedSplash();
      applyFastSplashScreen(targetDir);
    }
    saveProjectPackageCache(targetDir, packageName);
    syncPackageNameToManifest(targetDir, packageName);
    updateShellPackageName(packageName, activeShellDir);
    sendLog(`📦 应用包名已同步至原生壳与 manifest: "${packageName}"\n`);

    // 确保当前壳工程的签名证书与 signingConfigs 同步就绪
    const activeSigningCfg = getSigningConfig(targetDir);
    if (activeSigningCfg?.storeFile) {
      resolveKeystorePath(activeSigningCfg.storeFile, targetDir, activeShellDir);
      updateGradleSigning(activeSigningCfg, activeShellDir);
    }

    const projectIcon = findProjectIconPath(targetDir);
    const shellIcon = path.join(activeShellDir, 'app/src/main/res/drawable/icon.png');
    const fallbackLauncherIcon = path.join(activeShellDir, 'app/src/main/res/mipmap-xxhdpi/ic_launcher.png');
    const iconSource = (projectIcon && fs.existsSync(projectIcon))
      ? projectIcon
      : (fs.existsSync(shellIcon) ? shellIcon : (fs.existsSync(fallbackLauncherIcon) ? fallbackLauncherIcon : null));

    if (iconSource) {
      const iconTargets = isUniAppX
        ? [path.join(activeShellDir, 'app/src/main/res/mipmap-xxhdpi/ic_launcher.png')]
        : [
            path.join(activeShellDir, 'app/src/main/res/mipmap-xxhdpi/ic_launcher.png'),
            path.join(activeShellDir, 'app/src/main/res/drawable/icon.png'),
            path.join(activeShellDir, 'app/src/main/res/drawable-xxhdpi/icon.png'),
          ];
      for (const it of iconTargets) {
        const id = path.dirname(it);
        if (!fs.existsSync(id)) fs.mkdirSync(id, { recursive: true });
        if (path.resolve(iconSource) !== path.resolve(it)) {
          fs.copyFileSync(iconSource, it);
        }
      }
      sendLog(`🎨 应用桌面图标已同步 (${path.basename(iconSource)})${isUniAppX ? '' : '，已开启秒开直入模式'}\n`);
    }

    sendLog('\n==================================================\n', 'info');
    sendLog(`🔨 [Step 3/4] 调用本地 Gradle 编译 ${isUniAppX ? 'uni-app x ' : ''}原生 APK...\n`, 'info');
    sendLog('==================================================\n', 'info');

    if (currentEnv.sdk.ok) {
      syncLocalProperties(activeShellDir, currentEnv.sdk.path);
      sendLog(`🌐 跨设备 SDK 路径已同步到 local.properties: ${currentEnv.sdk.path}\n`);
    }

    const activeGradle = detectGradle(activeShellDir);
    const gradleBin = activeGradle.path
      ? activeGradle.path
      : (process.platform === 'win32' ? 'gradlew.bat' : './gradlew');

    const buildEnv = { ...process.env };
    if (currentEnv.jdk.ok) {
      buildEnv.JAVA_HOME = currentEnv.jdk.path;
      sendLog(`☕ 使用 JDK: ${currentEnv.jdk.path} (${currentEnv.jdk.version})\n`);
    }
    if (currentEnv.sdk.ok) {
      buildEnv.ANDROID_HOME = currentEnv.sdk.path;
      buildEnv.ANDROID_SDK_ROOT = currentEnv.sdk.path;
    }

    const gradleTasks = isUniAppX ? [':app:assembleDebug'] : ['assembleDebug'];
    const gradleProcess = spawn(gradleBin, gradleTasks, {
      cwd: activeShellDir,
      shell: true,
      env: buildEnv,
    });

    gradleProcess.stdout.on('data', (d) => sendLog(d.toString()));
    gradleProcess.stderr.on('data', (d) => sendLog(d.toString(), 'err'));

    gradleProcess.on('error', (e) => {
      sendLog(`\n❌ 无法启动 Gradle: ${e.message}\n`, 'err');
      ACTIVE_BUILD = null;
      sender.send('build-done', { success: false, message: e.message });
    });

    gradleProcess.on('close', (gCode) => {
      ACTIVE_BUILD = null;
      if (gCode !== 0) {
        sendLog(`\n❌ 原生打包失败，退出码: ${gCode}\n`, 'err');
        sender.send('build-done', { success: false, message: `Gradle 编译失败 (exit ${gCode})` });
        return;
      }

      sendLog('\n==================================================\n', 'info');
      sendLog('📦 [Step 4/4] 归档产出物并准备交付...\n', 'info');
      sendLog('==================================================\n', 'info');

      const apkSource = path.join(activeShellDir, 'app/build/outputs/apk/debug/app-debug.apk');
      let apkTarget = '';
      if (isCustomBase) {
        const customBaseDir = path.join(targetDir, 'unpackage/debug');
        if (!fs.existsSync(customBaseDir)) fs.mkdirSync(customBaseDir, { recursive: true });
        apkTarget = path.join(customBaseDir, customBaseApkName);
      } else {
        const distDir = path.join(targetDir, 'dist');
        if (!fs.existsSync(distDir)) fs.mkdirSync(distDir, { recursive: true });
        apkTarget = path.join(distDir, finalApkName);
      }

      if (fs.existsSync(apkSource)) {
        fs.copyFileSync(apkSource, apkTarget);
        sendLog(`✅ APK 文件已输出: ${apkTarget}\n`, 'info');
        if (isCustomBase) {
          sendLog(`💡 提示: 自定义基座已输出至 unpackage/debug/${customBaseApkName}！\n`, 'info');
          sendLog(`💡 请在 HBuilderX 中点击【运行】->【运行到手机或模拟器】->勾选【运行时是否使用自定义基座】开启实时调试。\n`, 'info');
        }
        const donePayload = {
          success: true,
          is_custom_base: isCustomBase,
          project_type: projectTypeInfo.projectType,
          apk_name: isCustomBase ? customBaseApkName : finalApkName,
          apk_path: apkTarget,
          message: isCustomBase
            ? `🎉 自定义基座打包成功！已自动输出至 unpackage/debug/${customBaseApkName}`
            : `🎉 ${isUniAppX ? 'uni-app x ' : ''}离线打包成功！产物已输出。`,
        };
        try { sender.send('build-done', donePayload); } catch (e) {}
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && mainWindow.webContents !== sender) {
          try { mainWindow.webContents.send('build-done', donePayload); } catch (e) {}
        }
      } else {
        sendLog(`❌ 未在预期位置找到编译产出: ${apkSource}\n`, 'err');
        const failPayload = { success: false, message: '未找到产出 APK' };
        try { sender.send('build-done', failPayload); } catch (e) {}
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && mainWindow.webContents !== sender) {
          try { mainWindow.webContents.send('build-done', failPayload); } catch (e) {}
        }
      }
    });
  };

  if (isCustomBase) {
    sendLog('🛠️ 自定义基座模式：跳过前端业务构建，准备原生调试基座...\n', 'info');
    const existingDist = findSourceDist(targetDir, appid, projectTypeInfo);
    if (existingDist && fs.existsSync(existingDist)) {
      sendLog(`📂 检测到现有工程离线资源，复用为基座底座: ${existingDist}\n`);
      await executeShellSteps(existingDist);
    } else {
      sendLog(`📄 使用极简基座 manifest 骨架直编原生壳...\n`);
      await executeShellSteps('__MINIMAL_BASE__');
    }
    return;
  }

  const strategy = determineBuildStrategy(targetDir, appid);

  if (strategy.mode === 'SKIP_AUTO') {
    sendLog(`💡 ${strategy.message}\n`, 'info');
    sendLog(`📂 目标资源目录: ${strategy.distPath}\n`);
    await executeShellSteps(strategy.distPath);
    return;
  }

  if (strategy.mode === 'ERROR' || strategy.mode === 'UNSUPPORTED') {
    sendLog(`\n❌ ${strategy.message}\n`, 'err');
    ACTIVE_BUILD = null;
    sender.send('build-done', { success: false, message: strategy.message });
    return;
  }

  if (strategy.mode === 'CLI') {
    sendLog(`⚙️ 执行前端构建命令 (${strategy.scriptName}): ${strategy.bin} ${strategy.args.join(' ')}\n`);
  } else if (strategy.mode === 'HX_CLI') {
    sendLog(`🔨 唤起 HBuilderX 本地 CLI 执行静默打包: ${strategy.bin} ${strategy.args.join(' ')}\n`, 'info');
  }

  const buildProcess = spawn(strategy.bin, strategy.args, {
    cwd: targetDir,
    shell: true,
    env: { ...process.env },
  });

  buildProcess.stdout.on('data', (d) => sendLog(d.toString()));
  buildProcess.stderr.on('data', (d) => sendLog(d.toString(), 'err'));

  buildProcess.on('error', (e) => {
    sendLog(`\n❌ 无法启动前端构建命令 ${strategy.bin}: ${e.message}\n`, 'err');
    ACTIVE_BUILD = null;
    sender.send('build-done', { success: false, message: e.message });
  });

  buildProcess.on('close', async (code) => {
    if (code !== 0) {
      // HBuilderX CLI 静默导出失败时（如工程未在 HX 中打开或未填 AppID），若已有本地构建产物则自动兜底复用
      const fallbackDist = findSourceDist(targetDir, appid, projectTypeInfo);
      if (strategy.mode === 'HX_CLI' && fallbackDist && fs.existsSync(fallbackDist)) {
        sendLog(`\n⚠️ HBuilderX CLI 导出返回退出码 ${code}，检测到工程已有本地产物，自动降级复用: ${fallbackDist}\n`, 'info');
        await executeShellSteps(fallbackDist);
        return;
      }
      sendLog(`\n❌ 前端资源构建失败，退出码: ${code}\n`, 'err');
      ACTIVE_BUILD = null;
      sender.send('build-done', { success: false, message: `前端构建失败 (exit ${code})` });
      return;
    }
    await executeShellSteps();
  });
}

// ── Electron 主窗口初始化 ──────────────────────────────────────────
let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 840,
    minWidth: 980,
    minHeight: 640,
    show: false, // 初始隐藏窗口，避免首屏渲染前展示纯黑底色
    backgroundColor: '#0d1117',
    title: 'uni-app 离线打包工作台 (Desktop)',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  // 页面首屏渲染就绪后再显示窗口，彻底杜绝黑屏闪烁
  const showTimer = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
    }
  }, 1200);

  mainWindow.once('ready-to-show', () => {
    clearTimeout(showTimer);
    mainWindow.show();
  });

  const devUrl = 'http://127.0.0.1:1420';
  const prodFile = path.join(__dirname, '../dist/index.html');

  if (app.isPackaged) {
    mainWindow.loadFile(prodFile);
  } else if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    // 开发模式下优先探测 Vite Dev Server (1420 端口)
    const net = require('net');
    const socket = new net.Socket();
    let isConnected = false;

    socket.setTimeout(250);
    socket.on('connect', () => {
      isConnected = true;
      socket.destroy();
      mainWindow.loadURL(devUrl);
    });
    const onFallback = () => {
      if (isConnected) return;
      socket.destroy();
      if (fs.existsSync(prodFile)) {
        mainWindow.loadFile(prodFile);
      } else {
        mainWindow.loadURL(devUrl).catch(() => {
          mainWindow.loadFile(prodFile);
        });
      }
    };
    socket.on('timeout', onFallback);
    socket.on('error', onFallback);
    socket.connect(1420, '127.0.0.1');
  }
}

// ── IPC Handlers 映射 ───────────────────────────────────────────────
function registerIpcHandlers() {
  ipcMain.handle('get_env_status', async () => {
    try {
      const env = detectAllEnv(WORKSPACE_DIR);
      SHELL_DIR = env.shell.path;
      UNIAPPX_SHELL_DIR = env.uniappxShell.path;
      return {
        overall_ok: Boolean(env.overallOk),
        jdk: {
          ok: Boolean(env.jdk.ok),
          path: env.jdk.path || '未检测到',
          version: env.jdk.version || '',
          error: env.jdk.error || '',
        },
        sdk: {
          ok: Boolean(env.sdk.ok),
          isMissing: Boolean(env.sdk.isMissing),
          path: env.sdk.path || '未检测到',
          error: env.sdk.error || '',
        },
        shell: {
          ok: Boolean(env.shell.ok),
          path: env.shell.path || '未检测到',
          error: env.shell.error || '',
        },
        gradle: {
          ok: Boolean(env.gradle.ok),
          isMissing: Boolean(env.gradle.isMissing),
          path: env.gradle.path || '未检测到',
          isWrapper: Boolean(env.gradle.isWrapper),
          error: env.gradle.error || '',
        },
        aar: {
          ok: Boolean(env.aar.ok),
          isMissing: Boolean(env.aar.isMissing),
          files: env.aar.files || [],
          count: env.aar.count || 0,
          path: env.aar.path || '',
        },
        uniappxShell: {
          ok: Boolean(env.uniappxShell?.ok),
          path: env.uniappxShell?.path || '未检测到',
          error: env.uniappxShell?.error || '',
        },
        uniappxAar: {
          ok: Boolean(env.uniappxAar?.ok),
          isMissing: Boolean(env.uniappxAar?.isMissing),
          count: env.uniappxAar?.count || 0,
          path: env.uniappxAar?.path || '',
        },
      };
    } catch (err) {
      console.error('[ipc] get_env_status error:', err);
      throw err;
    }
  });

  ipcMain.handle('get_project_config', async (_event, args) => {
    try {
      const targetDir = resolveTargetDir(args?.projectDir);
      let appkey = '';

      if (!targetDir) {
        const defaultCert = getSigningConfig();
        const certFile = resolveKeystorePath(defaultCert.storeFile);
        const certRes = extractSha1(certFile, defaultCert.storePassword);
        return {
          is_uni_app: true,
          project_dir: '',
          app_name: 'uni-app应用',
          version_name: '1.0.0',
          package_name: '',
          app_id: '__UNI__CUSTOM',
          app_key: appkey,
          apk_name: '',
          store_file: defaultCert.storeFile,
          store_password: defaultCert.storePassword,
          key_alias: defaultCert.keyAlias,
          key_password: defaultCert.keyPassword,
          sha1: certRes.sha1 || '',
          is_default_cert: Boolean(defaultCert.isDefault),
        };
      }

      if (!isUniAppProject(targetDir)) {
        return {
          is_uni_app: false,
          message: '所选目录不是有效的 uni-app 工程（未检测到 manifest.json 或 pages.json）',
          project_dir: targetDir,
        };
      }

      recordProjectDir(targetDir);

      let appName = 'uni-app应用';
      let version = '1.0.0';
      let appid = '__UNI__CUSTOM';
      let pkg = '';
      let isPackageExtracted = false;

      const projectTypeInfo = detectProjectType(targetDir);
      const activeShellDir = getActiveShellDir(targetDir);

      const manifestPath = findManifestPath(targetDir);
      const manifestJson = parseManifestJson(manifestPath);
      if (manifestJson) {
        if (manifestJson.name) appName = manifestJson.name;
        if (manifestJson.versionName) version = manifestJson.versionName;
        else if (manifestJson.version?.name) version = manifestJson.version.name;
        if (manifestJson.appid) appid = manifestJson.appid;

        const androidDistribute = manifestJson['app-plus']?.distribute?.android
          || manifestJson['app-android']?.distribute
          || manifestJson?.distribute?.android
          || manifestJson?.android;
        const manifestPkg = androidDistribute?.packagename
          || androidDistribute?.packageName
          || androidDistribute?.package_name
          || androidDistribute?.package
          || manifestJson['app-plus']?.packagename
          || manifestJson['app-plus']?.packageName
          || manifestJson['app-plus']?.package_name
          || manifestJson['app-android']?.packagename
          || manifestJson['app-android']?.packageName
          || manifestJson?.packagename
          || manifestJson?.packageName
          || manifestJson?.package_name;

        if (manifestPkg && typeof manifestPkg === 'string' && manifestPkg.trim()) {
          pkg = manifestPkg.trim();
          isPackageExtracted = true;
        }
      }

      // 文本正则兜底匹配 manifest.json
      if (!pkg && manifestPath && fs.existsSync(manifestPath)) {
        try {
          const raw = fs.readFileSync(manifestPath, 'utf8');
          const m = raw.match(/"(?:packagename|packageName|package_name|package)"\s*:\s*"([^"\r\n]+)"/i);
          if (m && m[1] && m[1].trim()) {
            pkg = m[1].trim();
            isPackageExtracted = true;
          }
        } catch (e) {}
      }

      // 如果根目录 manifest 仍未提取到包名或 appid，尝试探测 unpackage 目录下打包缓存或导出的 manifest.json
      if ((!pkg || appid === '__UNI__CUSTOM') && targetDir) {
        const candidatePaths = [
          path.join(targetDir, 'unpackage/dist/build/app-android/manifest.json'),
          path.join(targetDir, 'unpackage/dist/dev/app-android/manifest.json'),
          path.join(targetDir, 'unpackage/dist/build/app-plus/manifest.json'),
          path.join(targetDir, 'unpackage/dist/dev/app-plus/manifest.json'),
          appid && appid !== '__UNI__CUSTOM' ? path.join(targetDir, `unpackage/resources/${appid}/www/manifest.json`) : null,
        ].filter(Boolean);

        for (const cPath of candidatePaths) {
          if (fs.existsSync(cPath)) {
            const subJson = parseManifestJson(cPath);
            if (appid === '__UNI__CUSTOM' && (subJson?.appid || subJson?.id)) {
              appid = String(subJson.appid || subJson.id).trim();
            }
            if (!pkg) {
              const subDist = subJson?.['app-plus']?.distribute?.android || subJson?.['app-android']?.distribute;
              const subPkg = subDist?.packagename || subDist?.packageName || subDist?.package_name;
              if (subPkg && typeof subPkg === 'string' && subPkg.trim()) {
                pkg = subPkg.trim();
                isPackageExtracted = true;
              }
            }
            if (pkg && appid !== '__UNI__CUSTOM') break;
          }
        }
      }

      // 多级兜底提取 Android 包名（不锁定只读，便于 uni-app x 随时修改）
      if (!pkg) {
        const cachedProjPkg = getProjectPackageCache(targetDir);
        const hxPackName = cachedProjPkg ? '' : readHBuilderXAndroidPackageName(targetDir);
        const harmonyBundle = (!cachedProjPkg && !hxPackName && projectTypeInfo.isUniAppX)
          ? (manifestJson?.['app-harmony']?.distribute?.bundleName || '').trim()
          : '';
        pkg = cachedProjPkg || hxPackName || harmonyBundle || '';
      }

      if (pkg) {
        updateShellPackageName(pkg, activeShellDir);
      }

      // 查询该包名是否有历史缓存配置
      const pkgCache = pkg ? getPackageCache(pkg) : null;
      if (!appkey && pkgCache?.app_key) {
        appkey = pkgCache.app_key;
      }

      let apkName = '';
      const rcPath = path.join(targetDir, 'scripts/.packrc.json');
      if (fs.existsSync(rcPath)) {
        try {
          const rc = JSON.parse(fs.readFileSync(rcPath, 'utf8'));
          if (rc.apkName) apkName = rc.apkName;
        } catch (e) {}
      }
      if (!apkName && pkgCache?.apk_name) {
        apkName = pkgCache.apk_name;
      }
      if (!apkName) apkName = `${appName}_v${version}.apk`;

      // 仅优先读取当前项目私有配置或当前包名历史缓存，避免新项目串读上一个旧项目的全局 signing-config.json
      const projectCertConfig = getProjectSigningConfig(targetDir);
      const effectiveStoreFile = projectCertConfig?.storeFile || pkgCache?.store_file || '';
      const effectiveStorePassword = projectCertConfig?.storePassword || pkgCache?.store_password || '';
      const rawKeyAlias = projectCertConfig?.keyAlias || pkgCache?.key_alias || '';
      const effectiveKeyAlias = (rawKeyAlias && rawKeyAlias !== 'test')
        ? rawKeyAlias
        : (effectiveStoreFile ? (appid || '') : '');
      const effectiveKeyPassword = projectCertConfig?.keyPassword || pkgCache?.key_password || '';
      const effectiveSha1 = projectCertConfig?.sha1 || pkgCache?.sha1 || '';

      let certResult = { ok: false, sha1: '' };
      if (effectiveStoreFile && effectiveStorePassword) {
        const certFile = resolveKeystorePath(effectiveStoreFile, targetDir, activeShellDir);
        certResult = extractSha1(certFile, effectiveStorePassword);
      }
      const resolvedSha1 = certResult.sha1 || effectiveSha1 || '';
      const isDefaultCert = projectCertConfig?.isDefault !== undefined
        ? Boolean(projectCertConfig.isDefault)
        : Boolean(pkgCache?.is_default_cert);

      const buildStrategy = determineBuildStrategy(targetDir, appid);
      const existingDist = findSourceDist(targetDir, appid, projectTypeInfo);
      const hasExistingDist = Boolean(existingDist && fs.existsSync(existingDist));

      return {
        project_dir: targetDir,
        app_name: appName,
        version_name: version,
        package_name: pkg,
        is_package_extracted: isPackageExtracted,
        app_id: appid,
        app_key: appkey,
        apk_name: apkName,
        pack_type: pkgCache?.pack_type || 'release',
        store_file: effectiveStoreFile,
        store_password: effectiveStorePassword,
        key_alias: effectiveKeyAlias,
        key_password: effectiveKeyPassword,
        sha1: resolvedSha1,
        is_default_cert: isDefaultCert,
        has_package_cache: Boolean(pkgCache),
        is_uni_app: true,
        is_uni_app_x: projectTypeInfo.isUniAppX,
        is_vapor: projectTypeInfo.isVapor,
        project_type: projectTypeInfo.projectType,
        project_type_label: projectTypeInfo.label,
      };
    } catch (err) {
      console.error('[ipc] get_project_config error:', err);
      throw err;
    }
  });

  ipcMain.handle('save_project_config', async (_event, args) => {
    try {
      const cfg = args?.config || {};
      const targetDir = resolveTargetDir(cfg.project_dir || cfg.projectDir);
      if (!targetDir) throw new Error('未找到有效的 uni-app 项目目录');
      recordProjectDir(targetDir);

      const appkey = cfg.app_key ?? cfg.appKey ?? '';
      const apkName = cfg.apk_name ?? cfg.apkName ?? '';
      const appName = cfg.app_name ?? cfg.appName ?? '';
      const packageName = (cfg.package_name ?? cfg.packageName ?? '').trim();
      const storeFile = cfg.store_file ?? cfg.storeFile ?? '';
      const storePassword = cfg.store_password ?? cfg.storePassword ?? '';
      const keyAlias = cfg.key_alias ?? cfg.keyAlias ?? '';
      const keyPassword = cfg.key_password ?? cfg.keyPassword ?? '';
      const sha1 = cfg.sha1 ?? '';
      const isDefaultCert = Boolean(cfg.is_default_cert ?? cfg.isDefaultCert);

      if (storeFile || storePassword || keyAlias || sha1) {
        const signingCfg = {
          storeFile,
          storePassword,
          keyAlias,
          keyPassword,
          sha1,
          isDefault: isDefaultCert
        };
        saveSigningConfig(signingCfg);
        updateGradleSigning(signingCfg);
      }

      // 按包名持久化缓存完整配置
      if (packageName) {
        savePackageCache(packageName, {
          app_key: appkey,
          store_file: storeFile,
          store_password: storePassword,
          key_alias: keyAlias,
          key_password: keyPassword,
          sha1: sha1,
          is_default_cert: isDefaultCert,
          apk_name: apkName,
          pack_type: cfg.pack_type ?? cfg.packType ?? 'release',
        });
      }

      const projectTypeInfo = detectProjectType(targetDir);
      const activeShellDir = getActiveShellDir(targetDir);

      if (packageName) {
        saveProjectPackageCache(targetDir, packageName);
        syncPackageNameToManifest(targetDir, packageName);
        updateShellPackageName(packageName, activeShellDir);
      }

      if (appName) {
        const stringsXmlPath = path.join(activeShellDir, 'app/src/main/res/values/strings.xml');
        if (fs.existsSync(stringsXmlPath)) {
          fs.writeFileSync(
            stringsXmlPath,
            `<resources>\n    <string name="app_name">${escapeXml(appName)}</string>\n</resources>\n`
          );
        }
      }

      if (appkey && !projectTypeInfo.isUniAppX) {
        const manifestXml = path.join(activeShellDir, 'app/src/main/AndroidManifest.xml');
        if (fs.existsSync(manifestXml)) {
          let xml = fs.readFileSync(manifestXml, 'utf8');
          xml = xml.replace(
            /android:name="dcloud_appkey"\s+android:value="[^"]*"/,
            `android:name="dcloud_appkey"\n            android:value="${appkey}"`
          );
          fs.writeFileSync(manifestXml, xml, 'utf8');
        }
      }

      return { success: true };
    } catch (err) {
      console.error('[ipc] save_project_config error:', err);
      throw err;
    }
  });

  ipcMain.handle('get_project_icon', async (_event, args) => {
    try {
      const targetDir = resolveTargetDir(args?.projectDir);
      const projectIcon = findProjectIconPath(targetDir);
      let finalIconPath = null;

      if (projectIcon && fs.existsSync(projectIcon)) {
        finalIconPath = projectIcon;
      } else {
        const candidate1 = path.join(SHELL_DIR, 'app/src/main/res/drawable-xxhdpi/icon.png');
        const candidate2 = path.join(SHELL_DIR, 'app/src/main/res/drawable/icon.png');
        if (fs.existsSync(candidate1)) finalIconPath = candidate1;
        else if (fs.existsSync(candidate2)) finalIconPath = candidate2;
      }

      if (finalIconPath && fs.existsSync(finalIconPath)) {
        const ext = path.extname(finalIconPath).toLowerCase().replace('.', '');
        const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png');
        const buffer = fs.readFileSync(finalIconPath);
        return `data:${mime};base64,${buffer.toString('base64')}`;
      }
      return null;
    } catch (err) {
      console.error('[ipc] get_project_icon error:', err);
      return null;
    }
  });

  ipcMain.handle('upload_project_icon', async (_event, args) => {
    try {
      const { projectDir, dataUrl } = args || {};
      if (!dataUrl) throw new Error('缺少图标数据');
      const targetDir = resolveTargetDir(projectDir);

      const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, '');
      const buffer = Buffer.from(base64Data, 'base64');

      const activeShellDir = targetDir ? getActiveShellDir(targetDir) : SHELL_DIR;
      const isUniAppX = targetDir ? detectProjectType(targetDir).isUniAppX : false;
      const targetPaths = isUniAppX
        ? [path.join(activeShellDir, 'app/src/main/res/mipmap-xxhdpi/ic_launcher.png')]
        : [
            path.join(activeShellDir, 'app/src/main/res/drawable-xxhdpi/icon.png'),
            path.join(activeShellDir, 'app/src/main/res/drawable/icon.png'),
            path.join(activeShellDir, 'app/src/main/res/mipmap-xxhdpi/ic_launcher.png'),
          ];
      if (targetDir) {
        targetPaths.push(path.join(targetDir, isUniAppX ? 'static/logo.png' : 'src/static/logo.png'));
      }

      for (const target of targetPaths) {
        const dir = path.dirname(target);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(target, buffer);
      }

      if (!isUniAppX) {
        cleanStretchedSplash();
        if (targetDir) applyFastSplashScreen(targetDir);
      }
      return { success: true };
    } catch (err) {
      console.error('[ipc] upload_project_icon error:', err);
      throw err;
    }
  });

  ipcMain.handle('verify_cert', async (_event, args) => {
    try {
      const { storeFile, storePassword, keyAlias, keyPassword, projectDir } = args || {};
      const targetDir = resolveTargetDir(projectDir);
      const cleanStoreFile = (storeFile || '').trim();
      if (!cleanStoreFile) {
        return { success: false, error: '未选择证书文件' };
      }
      const pw = (storePassword || '').trim();
      if (!pw) {
        return { success: false, error: '证书密码不能为空' };
      }
      const certFile = resolveKeystorePath(cleanStoreFile, targetDir);

      const certResult = extractSha1(certFile, pw, { noCache: true });
      if (!certResult.ok) {
        return { success: false, error: certResult.error || '证书密码不匹配或解析失败' };
      }

      // 获取当前项目的 appid 作为保底别名
      let projectAppId = '';
      if (targetDir) {
        const manifestJson = parseManifestJson(findManifestPath(targetDir));
        if (manifestJson?.appid) projectAppId = manifestJson.appid;
      }

      // 优先从证书提取真实别名，若证书未提取到则直接使用当前项目的 uni App ID
      const realAlias = certResult.alias || projectAppId || (keyAlias && keyAlias !== 'test' ? keyAlias : '') || '';
      const finalKeyPassword = (keyPassword || pw).trim();

      const newCfg = {
        storeFile: cleanStoreFile,
        storePassword: pw,
        keyAlias: realAlias,
        keyPassword: finalKeyPassword,
        isDefault: false,
      };

      const fullCfg = {
        ...newCfg,
        sha1: certResult.sha1,
      };
      saveSigningConfig(fullCfg);
      updateGradleSigning(newCfg);

      let curPkg = '';
      if (targetDir) {
        const mPath = findManifestPath(targetDir);
        const mJson = parseManifestJson(mPath);
        curPkg = mJson?.['app-plus']?.distribute?.android?.packagename
          || mJson?.['app-plus']?.distribute?.android?.packageName
          || '';
      }
      if (curPkg) {
        savePackageCache(curPkg, {
          store_file: cleanStoreFile,
          store_password: pw,
          key_alias: realAlias,
          key_password: finalKeyPassword,
          sha1: certResult.sha1,
          is_default_cert: false,
        });
      }

      return {
        success: true,
        sha1: certResult.sha1,
        keyAlias: realAlias,
        keyPassword: finalKeyPassword
      };
    } catch (err) {
      console.error('[ipc] verify_cert error:', err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('import_cert_file', async (_event, args) => {
    try {
      const { filePath, projectDir } = args || {};
      if (!filePath || !fs.existsSync(filePath)) throw new Error('证书文件不存在');
      const targetDir = resolveTargetDir(projectDir);

      const cleanName = path.basename(filePath);
      const ext = path.extname(cleanName).toLowerCase();
      if (ext !== '.keystore' && ext !== '.jks') {
        throw new Error('仅支持 .keystore / .jks 证书文件');
      }

      const buffer = fs.readFileSync(filePath);
      const shellCertPath = path.join(SHELL_DIR, 'app', cleanName);
      const configCertPath = path.join(CONFIG_DIR, cleanName);

      fs.writeFileSync(shellCertPath, buffer);
      if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.writeFileSync(configCertPath, buffer);

      // 导入后立即全自动嗅探密码、别名与 SHA1
      let projectAppId = '';
      if (targetDir) {
        const manifestJson = parseManifestJson(findManifestPath(targetDir));
        if (manifestJson?.appid) projectAppId = manifestJson.appid;
      }

      const probeRes = probeKeystore(configCertPath);
      if (probeRes.ok) {
        const finalAlias = probeRes.keyAlias || projectAppId || '';
        const autoCfg = {
          storeFile: cleanName,
          storePassword: probeRes.storePassword,
          keyAlias: finalAlias,
          keyPassword: probeRes.keyPassword,
          isDefault: false,
        };

        try {
          saveSigningConfig({
            ...autoCfg,
            sha1: probeRes.sha1,
          });
          updateGradleSigning(autoCfg);
        } catch (e) {}

        return {
          fileName: cleanName,
          autoFilled: true,
          storePassword: probeRes.storePassword,
          keyAlias: finalAlias,
          keyPassword: probeRes.keyPassword,
          sha1: probeRes.sha1
        };
      }

      return {
        fileName: cleanName,
        autoFilled: false
      };
    } catch (err) {
      console.error('[ipc] import_cert_file error:', err);
      throw err;
    }
  });


  ipcMain.handle('pick_project_directory', async (_event, args) => {
    try {
      const defaultPath = args?.defaultPath && fs.existsSync(args.defaultPath) ? args.defaultPath : undefined;
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '选择 uni-app 项目根目录',
        defaultPath,
        properties: ['openDirectory'],
      });
      if (!res.canceled && res.filePaths.length > 0) {
        return res.filePaths[0];
      }
      return null;
    } catch (err) {
      console.error('[ipc] pick_project_directory error:', err);
      return null;
    }
  });

  ipcMain.handle('pick_certificate_file', async () => {
    try {
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '选择 Android 签名证书文件',
        properties: ['openFile'],
        filters: [{ name: 'KeyStore 证书', extensions: ['keystore', 'jks'] }],
      });
      if (!res.canceled && res.filePaths.length > 0) {
        return res.filePaths[0];
      }
      return null;
    } catch (err) {
      console.error('[ipc] pick_certificate_file error:', err);
      return null;
    }
  });

  ipcMain.handle('open_directory', async (_event, args) => {
    try {
      const dirPath = args?.dirPath;
      if (dirPath && fs.existsSync(dirPath)) {
        const stat = fs.statSync(dirPath);
        if (stat.isFile()) {
          shell.showItemInFolder(dirPath);
        } else {
          await shell.openPath(dirPath);
        }
      }
    } catch (err) {
      console.error('[ipc] open_directory error:', err);
    }
  });

  ipcMain.handle('open_url', async (_event, args) => {
    try {
      const url = args?.url;
      if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
        await shell.openExternal(url);
        return true;
      }
      return false;
    } catch (err) {
      console.error('[ipc] open_url error:', err);
      return false;
    }
  });

  ipcMain.handle('start_offline_build', async (event, args) => {
    try {
      if (isBuildBusy()) {
        event.sender.send('build-log', { text: '⏳ 已有打包任务正在运行中，请等待完成。\n', type: 'err' });
        event.sender.send('build-done', { success: false, message: '构建正在运行中' });
        return;
      }
      ACTIVE_BUILD = { startedAt: Date.now() };
      await runBuildPipeline(event.sender, args?.params);
    } catch (err) {
      ACTIVE_BUILD = null;
      console.error('[ipc] start_offline_build error:', err);
      event.sender.send('build-done', { success: false, message: err.message });
    }
  });

  ipcMain.handle('download_aar_libs', async (event, args) => {
    try {
      const shellDir = SHELL_DIR || detectShellDir(WORKSPACE_DIR).path;
      if (!shellDir) {
        throw new Error('未检测到 Android 宿主壳工程目录');
      }

      const libsDir = path.join(shellDir, 'app/libs');
      if (!fs.existsSync(libsDir)) {
        fs.mkdirSync(libsDir, { recursive: true });
      }

      const downloadUrl = (args?.url || '').trim() || DEFAULT_AAR_DOWNLOAD_URL;
      const tempZipPath = path.join(app.getPath('temp'), `dcloud_aar_${Date.now()}.zip`);
      const tempExtractDir = path.join(app.getPath('temp'), `dcloud_aar_ext_${Date.now()}`);

      event.sender.send('aar_download_progress', {
        stage: 'downloading',
        percent: 0,
        text: '正在连接 DCloud 核心库下载源...',
      });

      await downloadFileWithProgress(downloadUrl, tempZipPath, ({ receivedBytes, totalBytes, percent }) => {
        const receivedMb = (receivedBytes / 1024 / 1024).toFixed(1);
        const totalMb = totalBytes ? (totalBytes / 1024 / 1024).toFixed(1) : '?';
        event.sender.send('aar_download_progress', {
          stage: 'downloading',
          percent,
          text: `下载中 ${percent}% (${receivedMb}MB / ${totalMb}MB)`,
        });
      });

      event.sender.send('aar_download_progress', {
        stage: 'extracting',
        percent: 100,
        text: '下载完成，正在解压并写入 app/libs...',
      });

      fs.mkdirSync(tempExtractDir, { recursive: true });
      extractZip(tempZipPath, tempExtractDir);

      let aarFoundCount = 0;
      function scanAndCopy(currentDir) {
        if (!fs.existsSync(currentDir)) return;
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(currentDir, entry.name);
          if (entry.isDirectory()) {
            scanAndCopy(fullPath);
          } else if (entry.isFile() && (entry.name.endsWith('.aar') || entry.name.endsWith('.jar'))) {
            const destPath = path.join(libsDir, entry.name);
            fs.copyFileSync(fullPath, destPath);
            aarFoundCount++;
          }
        }
      }

      scanAndCopy(tempExtractDir);

      try {
        if (fs.existsSync(tempZipPath)) fs.unlinkSync(tempZipPath);
        if (fs.existsSync(tempExtractDir)) fs.rmSync(tempExtractDir, { recursive: true, force: true });
      } catch (cleanErr) {}

      if (aarFoundCount === 0) {
        throw new Error('解压完成，但在压缩包内未找到任何 .aar 或 .jar 库文件');
      }

      event.sender.send('aar_download_progress', {
        stage: 'done',
        percent: 100,
        text: `补全成功！已导入 ${aarFoundCount} 个核心库`,
      });

      return { success: true, count: aarFoundCount };
    } catch (err) {
      console.error('[ipc] download_aar_libs error:', err);
      event.sender.send('aar_download_progress', {
        stage: 'error',
        percent: 0,
        text: `下载或补全失败: ${err.message}`,
      });
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('download_android_sdk', async (event, args) => {
    try {
      let targetSdkDir = args?.targetDir || process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '';
      if (!targetSdkDir) {
        const localAppData = process.env['LOCALAPPDATA'] || '';
        targetSdkDir = localAppData ? path.join(localAppData, 'Android\\Sdk') : 'C:\\Android\\Sdk';
      }

      if (!fs.existsSync(targetSdkDir)) {
        fs.mkdirSync(targetSdkDir, { recursive: true });
      }

      const downloadUrl = (args?.url || '').trim() || DEFAULT_SDK_DOWNLOAD_URL;
      const tempZipPath = path.join(app.getPath('temp'), `android_sdk_mvp_${Date.now()}.zip`);
      const tempExtractDir = path.join(app.getPath('temp'), `android_sdk_ext_${Date.now()}`);

      event.sender.send('sdk_download_progress', {
        stage: 'downloading',
        percent: 0,
        text: '正在连接 Android SDK 基础套件下载源...',
      });

      await downloadFileWithProgress(downloadUrl, tempZipPath, ({ receivedBytes, totalBytes, percent }) => {
        const receivedMb = (receivedBytes / 1024 / 1024).toFixed(1);
        const totalMb = totalBytes ? (totalBytes / 1024 / 1024).toFixed(1) : '?';
        event.sender.send('sdk_download_progress', {
          stage: 'downloading',
          percent,
          text: `下载中 ${percent}% (${receivedMb}MB / ${totalMb}MB)`,
        });
      });

      event.sender.send('sdk_download_progress', {
        stage: 'extracting',
        percent: 100,
        text: '下载完成，正在解压 Android SDK 核心组件...',
      });

      fs.mkdirSync(tempExtractDir, { recursive: true });
      extractZip(tempZipPath, tempExtractDir);

      function mergeDir(src, dest) {
        if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
        const items = fs.readdirSync(src, { withFileTypes: true });
        for (const item of items) {
          const sPath = path.join(src, item.name);
          const dPath = path.join(dest, item.name);
          if (item.isDirectory()) {
            mergeDir(sPath, dPath);
          } else {
            fs.copyFileSync(sPath, dPath);
          }
        }
      }

      const rootItems = fs.readdirSync(tempExtractDir);
      let contentRoot = tempExtractDir;
      if (rootItems.length === 1 && fs.statSync(path.join(tempExtractDir, rootItems[0])).isDirectory()) {
        contentRoot = path.join(tempExtractDir, rootItems[0]);
      }

      mergeDir(contentRoot, targetSdkDir);

      // 补全 licenses/android-sdk-license（避免 Gradle 抱怨未接受许可协议）
      const licensesDir = path.join(targetSdkDir, 'licenses');
      if (!fs.existsSync(licensesDir)) {
        fs.mkdirSync(licensesDir, { recursive: true });
      }
      const licenseFile = path.join(licensesDir, 'android-sdk-license');
      if (!fs.existsSync(licenseFile)) {
        fs.writeFileSync(
          licenseFile,
          '8933bad161af4178b1185d1a37fbf41ea5269c55\nd56f5187479451eabf01fb78af6dfcb131a6481e\n24333f8a63b6825ea9c5514f83c2829b004d1fee\n',
          'utf8'
        );
      }

      try {
        if (fs.existsSync(tempZipPath)) fs.unlinkSync(tempZipPath);
        if (fs.existsSync(tempExtractDir)) fs.rmSync(tempExtractDir, { recursive: true, force: true });
      } catch (cleanErr) {}

      const currentShellDir = SHELL_DIR || detectShellDir(WORKSPACE_DIR).path;
      if (currentShellDir) {
        syncLocalProperties(currentShellDir, targetSdkDir);
      }

      event.sender.send('sdk_download_progress', {
        stage: 'done',
        percent: 100,
        text: '补全成功！Android SDK 基础套件已就绪',
      });

      return { success: true, path: targetSdkDir };
    } catch (err) {
      console.error('[ipc] download_android_sdk error:', err);
      event.sender.send('sdk_download_progress', {
        stage: 'error',
        percent: 0,
        text: `Android SDK 补全失败: ${err.message}`,
      });
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('download_gradle_wrapper', async (event, _args) => {
    try {
      const shellDir = SHELL_DIR || detectShellDir(WORKSPACE_DIR).path;
      if (!shellDir || !fs.existsSync(shellDir)) {
        throw new Error('未检测到 Android 宿主壳工程目录');
      }

      const wrapperDir = path.join(shellDir, 'gradle/wrapper');
      if (!fs.existsSync(wrapperDir)) {
        fs.mkdirSync(wrapperDir, { recursive: true });
      }

      event.sender.send('gradle_download_progress', {
        stage: 'init',
        percent: 20,
        text: '正在配置国内腾讯云 Gradle 8.7 极速镜像...',
      });

      // 1. 确保 gradle-wrapper.properties 指向国内腾讯云镜像
      const propFile = path.join(wrapperDir, 'gradle-wrapper.properties');
      const propContent = [
        'distributionBase=GRADLE_USER_HOME',
        'distributionPath=wrapper/dists',
        'distributionUrl=https\\://mirrors.cloud.tencent.com/gradle/gradle-8.7-bin.zip',
        'networkTimeout=30000',
        'validateDistributionUrl=true',
        'zipStoreBase=GRADLE_USER_HOME',
        'zipStorePath=wrapper/dists',
        '',
      ].join('\n');
      fs.writeFileSync(propFile, propContent, 'utf8');

      // 2. 确保 gradlew.bat 存在
      const wrapperBat = path.join(shellDir, 'gradlew.bat');
      if (!fs.existsSync(wrapperBat)) {
        const zipCandidates = [
          path.join(shellDir, 'uniapp-minimal-shell.zip'),
          path.join(WORKSPACE_DIR, 'uniapp-minimal-shell.zip'),
        ];
        for (const z of zipCandidates) {
          if (fs.existsSync(z)) {
            try {
              extractZip(z, shellDir);
              break;
            } catch (e) {}
          }
        }
      }

      // 3. 确保 gradle-wrapper.jar 存在
      const wrapperJar = path.join(wrapperDir, 'gradle-wrapper.jar');
      if (!fs.existsSync(wrapperJar)) {
        const zipCandidates = [
          path.join(shellDir, 'uniapp-minimal-shell.zip'),
          path.join(WORKSPACE_DIR, 'uniapp-minimal-shell.zip'),
        ];
        for (const z of zipCandidates) {
          if (fs.existsSync(z)) {
            try {
              extractZip(z, shellDir);
              break;
            } catch (e) {}
          }
        }
      }

      event.sender.send('gradle_download_progress', {
        stage: 'preheating',
        percent: 50,
        text: '正在验证并预热 Gradle 运行时环境...',
      });

      const isWin = process.platform === 'win32';
      const execBin = isWin ? path.join(shellDir, 'gradlew.bat') : path.join(shellDir, 'gradlew');

      if (fs.existsSync(execBin)) {
        const envInfo = detectAllEnv(WORKSPACE_DIR);
        const childEnv = { ...process.env };
        if (envInfo.jdk.ok) {
          childEnv.JAVA_HOME = envInfo.jdk.path;
        }

        await new Promise((resolve, reject) => {
          const proc = spawn(execBin, ['-v'], {
            cwd: shellDir,
            shell: true,
            env: childEnv,
          });

          proc.stdout.on('data', (d) => {
            const outStr = d.toString();
            const pctMatch = outStr.match(/(\d+)%/);
            if (pctMatch) {
              const pct = parseInt(pctMatch[1], 10);
              event.sender.send('gradle_download_progress', {
                stage: 'downloading',
                percent: Math.min(95, 50 + Math.floor(pct * 0.45)),
                text: `下载 Gradle 8.7 (${pct}%)...`,
              });
            }
          });

          proc.on('error', (err) => reject(err));
          proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Gradle 初始化退出码: ${code}`));
          });
        });
      }

      event.sender.send('gradle_download_progress', {
        stage: 'done',
        percent: 100,
        text: '补全成功！Gradle 8.7 极速环境已就绪',
      });

      return { success: true, path: execBin };
    } catch (err) {
      console.error('[ipc] download_gradle_wrapper error:', err);
      event.sender.send('gradle_download_progress', {
        stage: 'error',
        percent: 0,
        text: `Gradle 补全失败: ${err.message}`,
      });
      return { success: false, error: err.message };
    }
  });
}

const DEFAULT_AAR_DOWNLOAD_URL = process.env.AAR_DOWNLOAD_URL || 'https://gitee.com/ckjwq/jiora-ui/releases/download/v1.0.0/dcloud-core-libs-v8.zip';
const DEFAULT_SDK_DOWNLOAD_URL = process.env.SDK_DOWNLOAD_URL || 'https://gitee.com/ckjwq/jiora-ui/releases/download/v1.0.0/android-sdk-mvp-35.zip';

function downloadFileWithProgress(url, destPath, onProgress, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    if (maxRedirects <= 0) {
      return reject(new Error('重定向次数过多'));
    }

    if (fs.existsSync(url) && fs.statSync(url).isFile()) {
      try {
        fs.copyFileSync(url, destPath);
        if (onProgress) onProgress({ receivedBytes: 100, totalBytes: 100, percent: 100 });
        return resolve(destPath);
      } catch (err) {
        return reject(err);
      }
    }

    const client = url.startsWith('https') ? require('https') : require('http');
    const req = client.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) UniOfflinePack/1.0' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const redirectUrl = new URL(res.headers.location, url).toString();
        return downloadFileWithProgress(redirectUrl, destPath, onProgress, maxRedirects - 1)
          .then(resolve)
          .catch(reject);
      }

      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`下载请求失败，HTTP 状态码: ${res.statusCode}`));
      }

      const totalBytes = parseInt(res.headers['content-length'], 10) || 0;
      let receivedBytes = 0;
      const fileStream = fs.createWriteStream(destPath);

      res.on('data', (chunk) => {
        receivedBytes += chunk.length;
        if (totalBytes > 0 && onProgress) {
          const percent = Math.min(100, Math.round((receivedBytes / totalBytes) * 100));
          onProgress({ receivedBytes, totalBytes, percent });
        }
      });

      res.pipe(fileStream);

      fileStream.on('finish', () => {
        fileStream.close(() => resolve(destPath));
      });

      fileStream.on('error', (err) => {
        try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (e) {}
        reject(err);
      });
    });

    req.on('error', (err) => {
      try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (e) {}
      reject(err);
    });

    req.setTimeout(120000, () => {
      req.destroy(new Error('下载连接超时'));
    });
  });
}

function extractZip(zipFilePath, targetDir) {
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const isWin = process.platform === 'win32';
  const tarExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32\\tar.exe');

  if (isWin && fs.existsSync(tarExe)) {
    try {
      execSync(`"${tarExe}" -xf "${zipFilePath}" -C "${targetDir}"`, {
        timeout: 120000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return true;
    } catch (err) {
      console.warn('tar.exe 解压异常，尝试 PowerShell 解压:', err.message);
    }
  }

  if (isWin) {
    const psCmd = `powershell -NoProfile -Command "Expand-Archive -Path '${zipFilePath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force"`;
    execSync(psCmd, {
      timeout: 180000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return true;
  } else {
    execSync(`unzip -o "${zipFilePath}" -d "${targetDir}"`, {
      timeout: 120000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return true;
  }
}

// ── App 生命周期 ────────────────────────────────────────────────────
app.whenReady().then(() => {
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
