const {chromium} = require('playwright');
const fs = require('node:fs');

(async () => {
  const browser = await chromium.launch({executablePath:process.argv[2], chromiumSandbox:true, headless:true});
  try {
    const page = await browser.newPage();
    await page.goto('chrome://credits/');
    const credits = await page.content();
    if (credits.length < 100000 || !/redistribution/i.test(credits) || /This is sample credits page/i.test(credits))
      throw new Error('The browser did not supply complete third-party credits.');
    fs.writeFileSync(process.argv[3], credits, 'utf8');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
