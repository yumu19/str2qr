# 文字とQR

入力した文字列が、スライダーの操作に合わせて丸いドットでできたQRコードへ変形するWebアプリです。100%にすると、入力した文字列をQRリーダーで読み取れます。日本語、絵文字、改行に対応しています。変換はブラウザー内で行います。

## ローカルで開く

リポジトリのルートで以下を実行し、ブラウザーで http://localhost:8000 を開きます。

```sh
python3 -m http.server 8000
```

## GitHub Pages

GitHubにプッシュ後、リポジトリの **Settings → Pages** で **Deploy from a branch** を選び、`main` ブランチの `/ (root)` を公開します。ビルドは不要です。

## QRエンコーダー

[Project Nayuki の QR Code generator v1.8.0](https://github.com/nayuki/QR-Code-generator/tree/v1.8.0)（MITライセンス）をJavaScriptに変換して同梱しています。ライセンスと著作権表記は `vendor/qrcodegen.js` にあります。
