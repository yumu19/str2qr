# STR2QR

スライダーを動かすと、入力した文字が正方形に近い形に並びます。文字の線が伸び縮みし、線の先端がQRコードのマスになります。90%で読み取れる形になり、100%ですべてのマスが正方形になります。日本語、絵文字、改行に対応しています。変換はブラウザー内で行います。

## ローカルで開く

リポジトリのルートで以下を実行し、ブラウザーで http://localhost:8000 を開きます。

```sh
python3 -m http.server 8000
```

## GitHub Pages

GitHubにプッシュ後、リポジトリの **Settings → Pages** で **Deploy from a branch** を選び、`main` ブランチの `/ (root)` を公開します。ビルドは不要です。

## プレビューフォント

M PLUS Rounded 1c Regular を WOFF 形式で同梱しています。[SIL Open Font License 1.1](vendor/MPLUSRounded1c-OFL.txt)

## QRエンコーダー

[Project Nayuki の QR Code generator v1.8.0](https://github.com/nayuki/QR-Code-generator/tree/v1.8.0)（MITライセンス）をJavaScriptに変換して同梱しています。ライセンスと著作権表記は `vendor/qrcodegen.js` にあります。
