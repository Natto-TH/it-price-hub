name: อัปเดตราคาอัตโนมัติ

on:
  schedule:
    - cron: '7 1,7,13 * * *'      # เวลา UTC = 08:07, 14:07, 20:07 น. เวลาไทย
  workflow_dispatch:               # ปุ่ม Run workflow สำหรับสั่งอัปเดตทันที
  push:
    branches: [main]
    paths-ignore: ['data/prices.json', 'data/history.json']

permissions:
  contents: write    # ให้บอท commit ไฟล์ราคา
  pages: write       # ให้ deploy เว็บ
  id-token: write

concurrency:
  group: price-update
  cancel-in-progress: false

jobs:
  update:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    environment:
      name: github-pages
      url: ${{ steps.deploy.outputs.page_url }}
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: ติดตั้งโปรแกรมที่บอทใช้
        run: |
          npm install --no-audit --no-fund
          npx playwright install --with-deps chromium

      - name: ดึงราคาจากทุกร้าน
        run: npm run update

      - name: บันทึกราคาลง repo (เก็บประวัติทุกรอบ)
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add data/prices.json data/history.json
          git diff --staged --quiet || git commit -m "อัปเดตราคา $(TZ=Asia/Bangkok date '+%Y-%m-%d %H:%M')"
          git pull --rebase --autostash origin "${GITHUB_REF_NAME}"
          git push origin "HEAD:${GITHUB_REF_NAME}"

      - name: เตรียมไฟล์เว็บ
        run: mkdir -p _site && cp -r index.html data _site/

      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with:
          path: _site
      - name: Deploy ขึ้น GitHub Pages
        id: deploy
        uses: actions/deploy-pages@v4
