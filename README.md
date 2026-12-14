# souba-scan-test

相場チェック（古物商の相場アプリ）の後継「価格表示システム」のスキャン画面を、スマホの実機で試すためのテスト用サイトです。

- 公開先：https://endeavor0007-design.github.io/souba-scan-test/
- 中身は**架空の見本データだけ**（実在の商品・相場ではありません）。検索除け（robots.txt・noindex）。台帳の欄は外してあります。
- 本線は ai-money リポジトリの `projects/07_kobutsu_souba/`。このリポジトリには手で直さず、本線の束（tools/build_scan_app.mjs）から作り直して置き換えます。
- 中身：`site/`＝スキャン画面の束（台帳を外したもの）／`mock/dist-sample/`＝見本の配布（本線の見本＋Muse 検証のダミー A〜K）／`barcodes.html`＝計測用の架空のバーコード
