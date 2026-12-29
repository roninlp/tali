// Desktop IndexedDB + projection only. No UI, server, or external traffic.
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { build } from 'vite-plus'

const output = await build({
  configFile: false,
  logLevel: 'error',
  build: {
    write: false,
    lib: {
      entry: fileURLToPath(new URL('./mirror-scenario.mjs', import.meta.url)),
      name: 'MirrorScenario',
      formats: ['iife'],
    },
  },
})
const chunk = (Array.isArray(output) ? output[0] : output).output.find(
  item => item.isEntry,
)
const browser = await chromium.launch({
  channel: process.env.E2E_BROWSER_CHANNEL ?? 'chrome',
})
try {
  const page = await browser.newPage()
  await page.route('**/*', route =>
    route.fulfill({ contentType: 'text/html', body: '<body></body>' }),
  )
  await page.goto('https://mirror.invalid')
  await page.addScriptTag({ content: chunk.code })
  console.log(browser.version())
  for (const kind of ['task', 'note']) {
    for (const n of [100, 1000, 5000]) {
      console.log(
        JSON.stringify(
          await page.evaluate(
            ([size, type]) => window.MirrorScenario.measure(size, type),
            [n, kind],
          ),
        ),
      )
    }
  }
} finally {
  await browser.close()
}
