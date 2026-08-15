/**
 * dsh-plugin-backup Host half：一键导出 / 还原 DSH 已安装插件（JSON 快照）。
 *
 * 安装态来源（只读官方机制，与 plugin-console 相同）：
 * ① web profile 的 package.json —— dependencies（包名→源串）+ dsh.profile.bundles（bundle 层栈）
 * ② profile cordis.patch.yml —— `- insert:` 行（非 bundle 插件）+ `disabled` 标记
 *
 * 路由：
 *  - GET  /api/plugin-backup/export  → { ok, snapshot }（浏览器一键下载）
 *  - POST /api/plugin-backup/restore → { snapshot } → 增量还原，逐项结果
 *
 * 0 patch：完全官方机制——还原只执行 pnpm add + reconcile 层栈 + 写 profile
 * patch 行（配置 HMR 实时挂载），与 plugin-console 的安装路径一致。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'dsh-plugin-backup'

/** 需要宿主 web server（web 组合）。 */
export const inject = ['webServer']

/* ---------------- 路径 ---------------- */

/** 解析 DSH_HOME，与官方 dsh-home-paths 同规则：优先 $DSH_HOME，否则
 * `os.homedir()/.dsh`（Windows 上 homedir 走 USERPROFILE，忽略易被污染
 * 的 HOME 环境变量——服务器 HOME 常指向 C:\tmp 之类）。 */
function resolveDshHome() {
  const env = process.env.DSH_HOME
  if (env !== undefined && env.trim() !== '') return env
  return join(homedir(), '.dsh')
}

/** 当前 profile（web 默认）目录。 */
function profileWebDir() {
  return join(resolveDshHome(), 'profiles', 'web')
}

/** 当前 profile 的 cordis.patch.yml（用户 patch 层，配置 HMR watched）。 */
function profilePatchPath() {
  return join(profileWebDir(), 'cordis.patch.yml')
}

/* ---------------- 通用 ---------------- */

/** 用户插件名（排除官方命名空间与 cordis 内置）。 */
const isUserPlugin = (name) =>
  !name.startsWith('@deepseek-ai/') && !name.startsWith('@cordisjs/') && !name.startsWith('cordis:')

/** 由包名推导 insert id（与 plugin_install 同规则）。 */
const deriveId = (name) => name.replace(/^@/, '').replace(/[^a-z0-9-]/gi, '-').toLowerCase()

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** 读 profile 清单（package.json）。 */
function readProfileManifest() {
  const text = readText(join(profileWebDir(), 'package.json'))
  if (text === null) return {}
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

/* ---------------- patch 行解析（与 plugin-console 同策略） ---------------- */

/** 从任意 patch 内容解析全部 insert 行（profile patch 或 bundle 自带 patch）。 */
function readInsertRowsFrom(content) {
  if (content === null) return []
  const rows = []
  const lines = content.split('\n')
  let inInsert = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed === 'insert:' || trimmed.startsWith('- insert:')) {
      inInsert = true
      continue
    }
    if (!inInsert) continue
    // 缩进回到顶层列表（`- id:` 开头的非 insert 行）即离开 insert 块。
    if (/^- id:/.test(trimmed) && !line.startsWith('    ')) {
      inInsert = false
      continue
    }
    const idMatch = /^(\s*)- id:\s*([^\s]+)/.exec(line)
    if (idMatch === null) continue
    let rowName
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j]
      if (/^(\s*)- id:/.test(next) && !next.startsWith('    ')) break
      const nameMatch = /name:\s*(.+)/.exec(next.trim())
      if (nameMatch !== null) {
        rowName = nameMatch[1].trim().replace(/^['"]|['"]$/g, '')
        break
      }
    }
    rows.push({ id: idMatch[2], name: rowName ?? idMatch[2] })
  }
  return rows
}

/** 读 profile patch 的全部 insert 行。 */
function readInsertRows() {
  return readInsertRowsFrom(readText(profilePatchPath()))
}

/** 读 profile patch 的全部 `- id:` 顶层行及其 disabled 标记。 */
function readUiPlugins() {
  const content = readText(profilePatchPath())
  if (content === null) return []
  const rows = []
  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const match = /^- id:\s*([^\s]+)/.exec(line.trim())
    if (match === null) continue
    let disabled = false
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j]
      if (next.trimStart().startsWith('- id:')) break
      const dis = /disabled:\s*(true|false)/.exec(next.trim())
      if (dis !== null) disabled = dis[1] === 'true'
    }
    rows.push({ id: match[1], disabled })
  }
  return rows
}

/** 设置一个插件的 disabled 状态（新增或改现有行，保留其余内容）。写后 HMR 实时生效。 */
function writeUiPluginDisabled(id, disabled) {
  const file = profilePatchPath()
  const content = readText(file) ?? ''
  const significant = content.split('\n').filter((l) => l.trim() !== '[]')
  let targetLine = -1
  let targetIndent = ''
  for (let i = 0; i < significant.length; i += 1) {
    const match = /^- id:\s*([^\s]+)/.exec(significant[i].trim())
    if (match !== null && match[1] === id) {
      targetLine = i
      targetIndent = /^(\s*)-/.exec(significant[i])?.[1] ?? ''
      break
    }
  }
  if (targetLine === -1) {
    significant.push(`${targetIndent}- id: ${id}`)
    significant.push(`${targetIndent}  disabled: ${String(disabled)}`)
  } else {
    let disabledLine = -1
    for (let j = targetLine + 1; j < significant.length; j += 1) {
      const next = significant[j]
      if (next.trimStart().startsWith('- id:')) break
      if (/disabled:\s*(true|false)/.test(next.trim())) {
        disabledLine = j
        break
      }
    }
    if (disabledLine === -1) {
      significant.splice(targetLine + 1, 0, `${targetIndent}  disabled: ${String(disabled)}`)
    } else {
      significant[disabledLine] = `${targetIndent}  disabled: ${String(disabled)}`
    }
  }
  writeFileSync(file, `${significant.join('\n').trimEnd()}\n`)
  console.log(`[dsh-plugin-backup] set ${id} disabled=${String(disabled)} in ${file}`)
}

/** 写一个 insert 行（新增或按 id 更新 name）。写后配置 HMR 实时挂载。 */
function writeInsertRow(id, rowName) {
  const file = profilePatchPath()
  let content = readText(file) ?? '[]\n'
  const lines = content.split('\n')
  // 丢弃空数组文档行（`[]`）——追加 insert 块后不能残留（双文档 YAML 启动失败）。
  const significant = lines.filter((l) => l.trim() !== '[]' && l.trim() !== '')
  const existing = readInsertRows()
  if (existing.some((r) => r.id === id)) {
    // 更新已有行：定位并替换 name 值。
    let inInsert = false
    const out = []
    for (let i = 0; i < significant.length; i += 1) {
      const line = significant[i]
      const trimmed = line.trim()
      if (trimmed === 'insert:' || trimmed.startsWith('- insert:')) {
        inInsert = true
        out.push(line)
        continue
      }
      if (inInsert && /^- id:/.test(trimmed) && !line.startsWith('    ')) inInsert = false
      const idMatch = inInsert ? /^(\s*)- id:\s*([^\s]+)/.exec(line) : null
      if (idMatch !== null && idMatch[2] === id) {
        out.push(line)
        const indent = idMatch[1]
        let replaced = false
        for (let j = i + 1; j < significant.length; j += 1) {
          const next = significant[j]
          if (/^(\s*)- id:/.test(next.trim()) && !next.startsWith('    ')) break
          if (/name:/.test(next.trim())) {
            out.push(`${indent}  name: '${rowName}'`)
            replaced = true
            significant[j] = '' // mark consumed
            break
          }
        }
        if (!replaced) out.push(`${indent}  name: '${rowName}'`)
        continue
      }
      out.push(line)
    }
    writeFileSync(file, `${out.filter((l) => l !== '').join('\n')}\n`)
    return
  }
  // 新增：append 一个 insert 块。name 必须加引号——YAML 中 `@` 开头是保留指示符。
  significant.push('', '- insert:')
  significant.push(`    - id: ${id}`)
  significant.push(`      name: '${rowName}'`)
  writeFileSync(file, `${significant.join('\n')}\n`)
  console.log(`[dsh-plugin-backup] wrote insert row ${id} (${rowName}) to ${file}`)
}

/* ---------------- bundle 管理（pnpm + reconcile，与 plugin-console 同机制） ---------------- */

/** 已安装包是否声明 dsh.bundle（profile 层候选）。 */
function exportsBundlePatch(packageName) {
  try {
    const manifest = JSON.parse(readFileSync(join(profileWebDir(), 'node_modules', packageName, 'package.json'), 'utf8'))
    return manifest.dsh?.bundle?.patch !== undefined
  } catch {
    return false
  }
}

/** 解析 pnpm add 后 profile 依赖里的真实包名（源串可能是路径/git，依赖 key 才是包名）。 */
function resolveInstalledName(source) {
  const manifest = readProfileManifest()
  const deps = manifest.dependencies ?? {}
  if (typeof deps[source] === 'string') return source
  const hit = Object.keys(deps).find((key) => deps[key] === source || deps[key]?.includes(source))
  return hit ?? null
}

/** 复刻官方 dsh plugin 的 reconcile：按已安装状态维护 `dsh.profile.bundles` 层栈。 */
function reconcileBundles(added, beforeManifest) {
  const before = beforeManifest ?? readProfileManifest()
  const beforeDeps = new Set(Object.keys(before.dependencies ?? {}))
  const manifest = readProfileManifest()
  const dependencies = Object.keys(manifest.dependencies ?? {})
  const dependencySet = new Set(dependencies)
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const joined = []
  for (const packageName of dependencies) {
    if (exportsBundlePatch(packageName) && !bundles.includes(packageName)) {
      bundles.push(packageName)
      if (!added.includes(packageName)) added.push(packageName)
      joined.push(packageName)
    }
  }
  // 移除路径：只有「曾是依赖或现在是依赖」的层才可能被移除；模板 bundle 永不触碰。
  const removed = []
  for (const packageName of [...bundles]) {
    const wasDependency = beforeDeps.has(packageName) || dependencySet.has(packageName)
    const stillBundle = dependencySet.has(packageName) && exportsBundlePatch(packageName)
    if (wasDependency && !stillBundle) {
      bundles.splice(bundles.indexOf(packageName), 1)
      removed.push(packageName)
    }
  }
  if (joined.length === 0 && removed.length === 0) return []
  manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles } }
  writeFileSync(join(profileWebDir(), 'package.json'), `${JSON.stringify(manifest, undefined, 2)}\n`)
  console.log(`[dsh-plugin-backup] reconciled bundles: +${joined.join(', ') || 'none'} -${removed.join(', ') || 'none'}`)
  return joined
}

/**
 * 解析 pnpm 可执行路径。Windows 上 pnpm 是 `pnpm.cmd` 脚本，Node spawn 不带
 * shell 拉不起 `.cmd`（官方 CLI 靠 `shell: true` 规避）——这里显式解析全路径，
 * 先搜 PATH，再兜底 `%APPDATA%\npm`（npm 全局 bin 的默认位置）。
 */
function resolvePnpm() {
  if (process.platform !== 'win32') return 'pnpm'
  const candidates = ['pnpm.cmd', 'pnpm.exe', 'pnpm']
  for (const dir of (process.env.PATH ?? '').split(';').filter((d) => d !== '')) {
    for (const candidate of candidates) {
      try {
        const full = join(dir, candidate)
        if (existsSync(full)) return full
      } catch {
        // 目录不可读则跳过
      }
    }
  }
  const appdata = process.env.APPDATA
  if (appdata !== undefined && appdata !== '') {
    const fallback = join(appdata, 'npm', 'pnpm.cmd')
    if (existsSync(fallback)) return fallback
  }
  return 'pnpm'
}

/** 在 profile 目录跑 pnpm 子命令，然后 reconcile 层栈。 */
function runPnpm(args) {
  const before = readProfileManifest()
  const result = spawnSync(resolvePnpm(), args, {
    cwd: profileWebDir(),
    encoding: 'utf8',
    timeout: 120_000,
    // 官方 CLI 同款：win32 下经 shell 启动（.cmd 需要 cmd.exe 解释）。
    shell: process.platform === 'win32',
  })
  const output = (result.stdout ?? '') + (result.stderr ?? '')
  if (result.status !== 0) {
    return { ok: false, output: output.slice(-1000) }
  }
  reconcileBundles([], before)
  return { ok: true, output: output.slice(-500) }
}

/* ---------------- 导出快照 ---------------- */

/** bundle 插件的挂载 id：读其自带 cordis.patch.yml 的首个 insert id；读不到则按名推导。 */
function bundleMountId(bundleName) {
  const patch = readText(join(profileWebDir(), 'node_modules', bundleName, 'cordis.patch.yml'))
  const rows = readInsertRowsFrom(patch)
  return rows.length > 0 ? rows[0].id : deriveId(bundleName)
}

/**
 * 构建导出快照：bundle 层（有安装源的第三方包）+ insert 行（非 bundle 插件）
 * + disabled 标记。官方/模板层（无依赖源）不导出。
 */
function buildSnapshot() {
  const manifest = readProfileManifest()
  const deps = manifest.dependencies ?? {}
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const disabledById = new Map(readUiPlugins().map((r) => [r.id, r.disabled]))
  const plugins = []
  for (const bundleName of bundles) {
    if (!isUserPlugin(bundleName)) continue
    const source = deps[bundleName]
    if (typeof source !== 'string') continue // 模板/内置层，无安装源，跳过
    const id = bundleMountId(bundleName)
    plugins.push({
      name: bundleName,
      kind: 'bundle',
      source,
      id,
      disabled: disabledById.get(id) === true,
    })
  }
  const bundleByName = new Map(plugins.map((p) => [p.name, p]))
  for (const row of readInsertRows()) {
    // insert 行若指向已导出的 bundle（id 或 name 重合）→ 并入该条目的 id 信息。
    const existing = bundleByName.get(row.name) ?? [...bundleByName.values()].find((p) => p.id === row.id)
    if (existing !== undefined) {
      existing.id = row.id
      if (disabledById.get(row.id) === true) existing.disabled = true
      continue
    }
    if (!isUserPlugin(row.name)) continue
    plugins.push({
      name: row.name,
      kind: 'plugin',
      source: row.name,
      id: row.id,
      disabled: disabledById.get(row.id) === true,
    })
  }
  return {
    version: 3,
    exportedAt: new Date().toISOString(),
    plugins,
    skills: collectSkills(),
    config: { files: collectRootConfigFiles() },
  }
}

/* ---------------- 配置备份（$DSH_HOME 根下配置文件，含 API Key / 模型提供商） ---------------- */

/** 根下需要排除的非配置文件（匿名身份标记，不属于配置）。 */
const CONFIG_EXCLUDE = new Set(['.anonymous-user-id'])

/** 收集 $DSH_HOME 根下全部配置文件（直接子文件，不含子目录）。 */
function collectRootConfigFiles() {
  const root = resolveDshHome()
  const files = []
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return files
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (CONFIG_EXCLUDE.has(entry.name)) continue
    let content
    try {
      content = readFileSync(join(root, entry.name))
    } catch {
      continue
    }
    const text = content.toString('utf8')
    if (text.includes('\uFFFD')) {
      files.push({ path: entry.name, content: content.toString('base64'), encoding: 'base64' })
    } else {
      files.push({ path: entry.name, content: text })
    }
  }
  return files
}

/** 还原配置文件：写回 $DSH_HOME/<path>（同名覆盖）。凭据类文件写 0600。 */
function restoreConfigFiles(list) {
  const root = resolveDshHome()
  const results = []
  for (const raw of list ?? []) {
    const rel = raw?.path
    if (!safeRelPath(rel)) {
      results.push({ name: String(rel ?? '(empty)'), kind: 'config', status: 'failed', message: '非法文件路径' })
      continue
    }
    try {
      const target = join(root, rel)
      mkdirSync(dirname(target), { recursive: true })
      const data = raw?.encoding === 'base64'
        ? Buffer.from(String(raw.content ?? ''), 'base64')
        : Buffer.from(String(raw.content ?? ''), 'utf8')
      const mode = rel.endsWith('.credentials.yaml') ? 0o600 : undefined
      writeFileSync(target, data, mode !== undefined ? { mode } : undefined)
      results.push({ name: rel, kind: 'config', status: 'installed', message: `已写回（${target}）` })
    } catch (error) {
      results.push({ name: String(rel), kind: 'config', status: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }
  return results
}

/* ---------------- 技能备份（$DSH_HOME/skills，用户自定义） ---------------- */

/** 用户自定义技能根（$DSH_HOME/skills）。 */
function skillsRoot() {
  return join(resolveDshHome(), 'skills')
}

/**
 * 递归收集目录下全部文件，返回 [{ path(相对，正斜杠), content, encoding? }]。
 * 文本按 UTF-8 存原文（含 U+FFFD 替换符视为二进制，转 base64）。
 */
function collectDirFiles(dir, base) {
  const files = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return files
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    const rel = base === '' ? entry.name : `${base}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...collectDirFiles(full, rel))
    } else if (entry.isFile()) {
      let content
      try {
        content = readFileSync(full)
      } catch {
        continue
      }
      const text = content.toString('utf8')
      if (text.includes('\uFFFD')) {
        files.push({ path: rel, content: content.toString('base64'), encoding: 'base64' })
      } else {
        files.push({ path: rel, content: text })
      }
    }
  }
  return files
}

/** 收集全部自定义技能（每个技能一个目录，含全部文件）。 */
function collectSkills() {
  const root = skillsRoot()
  const skills = []
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return skills
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const files = collectDirFiles(join(root, entry.name), '')
    if (files.length === 0) continue
    skills.push({ name: entry.name, root: 'dsh', files })
  }
  return skills
}

/** 相对路径是否安全（无 ..、非绝对路径）。 */
function safeRelPath(rel) {
  if (typeof rel !== 'string' || rel === '') return false
  if (rel.includes('..')) return false
  if (rel.startsWith('/') || rel.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(rel)) return false
  return true
}

/** 还原技能：写回 $DSH_HOME/skills/<name>/（同名覆盖，不删其他文件）。 */
function restoreSkills(list) {
  const root = skillsRoot()
  const results = []
  for (const raw of list ?? []) {
    const name = typeof raw?.name === 'string' ? raw.name : ''
    if (name === '' || !safeRelPath(name)) {
      results.push({ name: name || '(empty)', kind: 'skill', status: 'failed', message: '非法技能名' })
      continue
    }
    const files = Array.isArray(raw?.files) ? raw.files : []
    if (files.length === 0) {
      results.push({ name, kind: 'skill', status: 'skipped', message: '无文件内容' })
      continue
    }
    try {
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      let written = 0
      let failed = 0
      for (const file of files) {
        const rel = file?.path
        if (!safeRelPath(rel)) {
          failed += 1
          continue
        }
        const target = join(dir, rel)
        mkdirSync(dirname(target), { recursive: true })
        const data = file?.encoding === 'base64'
          ? Buffer.from(String(file.content ?? ''), 'base64')
          : Buffer.from(String(file.content ?? ''), 'utf8')
        writeFileSync(target, data)
        written += 1
      }
      results.push({
        name,
        kind: 'skill',
        status: failed > 0 ? 'failed' : 'installed',
        message: failed > 0
          ? `已写 ${written} 个文件，${failed} 个路径非法跳过（${dir}）`
          : `已写回 ${written} 个文件（${dir}）`,
      })
    } catch (error) {
      results.push({ name, kind: 'skill', status: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }
  return results
}

/* ---------------- 还原（增量） ---------------- */

/** 增量还原：已安装的跳过，缺失的安装（bundle → pnpm add + 层栈；插件 → pnpm add + insert 行）。 */
function restoreSnapshot(snapshot) {
  const manifest = readProfileManifest()
  const deps = new Set(Object.keys(manifest.dependencies ?? {}))
  const existingInserts = readInsertRows()
  const results = []
  const list = Array.isArray(snapshot?.plugins) ? snapshot.plugins : []
  for (const raw of list) {
    const entryName = typeof raw?.name === 'string' ? raw.name : ''
    const kind = raw?.kind === 'bundle' ? 'bundle' : 'plugin'
    const source = typeof raw?.source === 'string' && raw.source !== '' ? raw.source : entryName
    if (entryName === '') {
      results.push({ name: '(empty)', kind, status: 'failed', message: '条目缺少 name' })
      continue
    }
    if (!isUserPlugin(entryName)) {
      results.push({ name: entryName, kind, status: 'skipped', message: '官方/内置插件，不还原' })
      continue
    }
    try {
      if (kind === 'bundle') {
        const already = resolveInstalledName(source) !== null || deps.has(entryName)
        if (already) {
          results.push({ name: entryName, kind, status: 'skipped', message: '已在 dependencies 中' })
        } else {
          const r = runPnpm(['add', source])
          if (!r.ok) {
            results.push({ name: entryName, kind, status: 'failed', message: `pnpm add 失败：${r.output}` })
            continue
          }
          const realName = resolveInstalledName(source) ?? entryName
          results.push({ name: entryName, kind, status: 'installed', message: `已安装（${realName}，源 ${source}）——重启 web 生效` })
        }
      } else {
        const id = typeof raw?.id === 'string' && raw.id !== '' ? raw.id : deriveId(entryName)
        const exists = existingInserts.some((r) => r.id === id) || existingInserts.some((r) => r.name === entryName)
        if (exists) {
          results.push({ name: entryName, kind, status: 'skipped', message: 'insert 行已存在' })
        } else {
          const r = runPnpm(['add', entryName])
          if (!r.ok) {
            results.push({ name: entryName, kind, status: 'failed', message: `pnpm add 失败：${r.output}` })
            continue
          }
          const realName = resolveInstalledName(entryName) ?? entryName
          if (exportsBundlePatch(realName)) {
            results.push({ name: entryName, kind, status: 'installed', message: `已安装（${realName} 声明 dsh.bundle，进层栈）——重启 web 生效` })
          } else {
            writeInsertRow(id, realName)
            results.push({ name: entryName, kind, status: 'installed', message: `已安装并写 insert 行 ${id}（配置 HMR 实时生效）` })
          }
        }
      }
      // 快照里标记了禁用的 → 补写 disabled 标记。
      if (raw?.disabled === true) {
        const markId = typeof raw?.id === 'string' && raw.id !== '' ? raw.id : (kind === 'bundle' ? bundleMountId(entryName) : deriveId(entryName))
        writeUiPluginDisabled(markId, true)
      }
    } catch (error) {
      results.push({ name: entryName, kind, status: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { results }
}

/* ---------------- 路由 ---------------- */

/** 收集请求体文本。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    if (req?.on === undefined) {
      resolve('')
      return
    }
    let body = ''
    req.on('data', (chunk) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

/** 注册备份/还原路由。 */
export function apply(ctx) {
  const webServer = ctx.webServer
  if (webServer === undefined) return
  return webServer.register({
    kind: 'prefix',
    path: '/api/plugin-backup',
    handler: async (req, res) => {
      const json = (status, body) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(body))
      }
      const url = req?.url ?? '/'
      const method = req?.method ?? 'GET'
      const path = url.split('?')[0] ?? '/'
      try {
        // 导出：浏览器一键下载
        if (method === 'GET' && (path === '/api/plugin-backup/export' || path === '/api/plugin-backup/export/')) {
          json(200, { ok: true, snapshot: buildSnapshot() })
          return
        }
        // 还原：body { snapshot }（或裸快照对象），增量还原
        if (method === 'POST' && (path === '/api/plugin-backup/restore' || path === '/api/plugin-backup/restore/')) {
          const body = await readBody(req)
          let parsed
          try {
            parsed = JSON.parse(body)
          } catch {
            json(400, { ok: false, message: '请求体不是合法 JSON' })
            return
          }
          const snapshot = parsed?.snapshot ?? parsed
          const hasPlugins = Array.isArray(snapshot?.plugins)
          const hasSkills = Array.isArray(snapshot?.skills)
          const hasConfig = snapshot?.config !== undefined && Array.isArray(snapshot.config.files)
          if (!hasPlugins && !hasSkills && !hasConfig) {
            json(400, { ok: false, message: '快照缺少 plugins/skills/config（不是本插件导出的 JSON）' })
            return
          }
          const results = []
          if (hasPlugins) results.push(...restoreSnapshot(snapshot).results)
          if (hasSkills) results.push(...restoreSkills(snapshot.skills))
          if (hasConfig) results.push(...restoreConfigFiles(snapshot.config.files))
          json(200, { ok: true, results })
          return
        }
        json(404, { ok: false, message: 'not found' })
      } catch (error) {
        json(500, { ok: false, message: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}
