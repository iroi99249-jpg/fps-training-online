# server

Node.js + ws サーバー。静的配信（public/ と shared/）と WebSocket を同一ポートで提供する。

- `server.js` … HTTP静的配信＋WebSocket、メッセージ検証、レート制限、ハートビート
- `rooms.js` … ルーム管理ロジック（公開／非公開、招待コード、最大8人、ホスト管理、再接続トークン）

ルームはメモリ管理のみで、再起動すると全ルームが閉じる。
起動: `npm start`（PORT環境変数でポート変更可）
