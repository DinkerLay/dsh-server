import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileClientPluginSource } from '@dsh-server/plugin-compiler'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const distDir = path.join(root, 'dist')
await fs.mkdir(distDir, { recursive: true })

const sourceCode = await fs.readFile(path.join(root, 'src/client/index.tsx'), 'utf8')
const compiled = await compileClientPluginSource({
  pluginId: '@dsh-server/feature-openui',
  sourceCode,
  loader: 'tsx',
  allowBundledDeps: true,
  resolveDir: path.join(root, 'src/client'),
  minify: true,
})

await fs.writeFile(path.join(distDir, 'client.js'), compiled.compiledJs, 'utf8')
await fs.writeFile(
  path.join(distDir, 'manifest.json'),
  JSON.stringify(
    {
      id: compiled.pluginId,
      rev: compiled.rev,
      externalDeps: compiled.externalDeps,
      injectServices: compiled.injectServices,
      bytes: compiled.bytes,
    },
    null,
    2,
  ),
  'utf8',
)

console.log(
  `[feature-openui] Built client.js (${compiled.bytes} bytes, rev=${compiled.rev}, externals=${compiled.externalDeps.join(',')})`,
)
