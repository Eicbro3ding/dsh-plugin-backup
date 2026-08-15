// 冒烟测试：不安装、不修改任何文件，仅验证 Host 半的导出/还原路由逻辑。
// 用假 ctx 捕获 webServer 路由，对真实 profile 状态跑 GET export。
// 用法：node tests/smoke.js
import { apply } from '../lib/index.mjs'

let captured = null
const ctx = {
  webServer: {
    register(route) {
      captured = route
      return () => {}
    },
  },
}
const dispose = apply(ctx)
if (typeof dispose !== 'function') throw new Error('apply should return a disposer')
console.log('route path:', captured?.path, '| kind:', captured?.kind)

function call(method, url, body) {
  return new Promise((resolve, reject) => {
    const req = {
      url,
      method,
      on(ev, cb) {
        if (ev === 'data' && body !== undefined) cb(Buffer.from(body))
        if (ev === 'end') cb()
      },
    }
    const chunks = []
    const res = {
      statusCode: 0,
      setHeader() {},
      end(text) {
        chunks.push(text)
        resolve({ status: this.statusCode, body: chunks.join('') })
      },
    }
    captured.handler(req, res).catch(reject)
  })
}

// 1) 导出
const exp = await call('GET', '/api/plugin-backup/export', undefined)
const expBody = JSON.parse(exp.body)
console.log('export status:', exp.status, '| ok:', expBody.ok)
const plugins = expBody.snapshot?.plugins ?? []
console.log('exported plugins:', plugins.length)
for (const p of plugins) {
  console.log(`  - ${p.name} (${p.kind}) source=${p.source} id=${p.id} disabled=${p.disabled}`)
}
const skills = expBody.snapshot?.skills ?? []
console.log('exported skills:', skills.length, '| version:', expBody.snapshot?.version)
for (const s of skills) {
  console.log(`  - ${s.name} (root=${s.root}, ${(s.files ?? []).length} files): ${(s.files ?? []).map((f) => f.path).join(', ')}`)
}
const configFiles = expBody.snapshot?.config?.files ?? []
console.log('exported config files:', configFiles.length)
for (const f of configFiles) {
  console.log(`  - ${f.path}${f.encoding ? ' (base64)' : ''}`)
}

// 2) 还原：空快照（no-op，不应报错）
const empty = await call('POST', '/api/plugin-backup/restore', JSON.stringify({ snapshot: { version: 3, plugins: [], skills: [], config: { files: [] } } }))
console.log('empty restore status:', empty.status, '| body:', empty.body)

// 2b) 还原：仅 skills 空数组（无 plugins 也应通过）
const skillsOnly = await call('POST', '/api/plugin-backup/restore', JSON.stringify({ snapshot: { version: 3, skills: [] } }))
console.log('skills-only restore status:', skillsOnly.status, '| body:', skillsOnly.body)

// 2c) 还原：恶意技能名（路径穿越应 failed，不写盘）
const evilSkill = await call('POST', '/api/plugin-backup/restore', JSON.stringify({ snapshot: { skills: [{ name: '../evil', files: [{ path: 'SKILL.md', content: 'x' }] }] } }))
console.log('evil skill restore status:', evilSkill.status, '| body:', evilSkill.body)

// 2d) 还原：恶意配置路径（应 failed，不写盘）
const evilConfig = await call('POST', '/api/plugin-backup/restore', JSON.stringify({ snapshot: { config: { files: [{ path: '../../evil', content: 'x' }] } } }))
console.log('evil config restore status:', evilConfig.status, '| body:', evilConfig.body)

// 3) 还原：坏 JSON
const bad = await call('POST', '/api/plugin-backup/restore', 'not-json')
console.log('bad json status:', bad.status, '| body:', bad.body)

// 4) 还原：缺 plugins 数组
const noList = await call('POST', '/api/plugin-backup/restore', JSON.stringify({ snapshot: { version: 1 } }))
console.log('missing plugins status:', noList.status, '| body:', noList.body)

// 5) 还原：官方插件条目（应 skipped，不安装）
const official = await call('POST', '/api/plugin-backup/restore', JSON.stringify({ snapshot: { plugins: [{ name: '@deepseek-ai/dsh-base', kind: 'bundle', source: 'github:fake/x' }] } }))
console.log('official restore status:', official.status, '| body:', official.body)

dispose()
console.log('\nSMOKE OK')
