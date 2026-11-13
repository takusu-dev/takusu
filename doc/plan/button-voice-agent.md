# ボタン起動の音声エージェント

2026-11-13 の方針変更。常駐エージェントの開発を終了し、明示的に開始した
会話セッションを中心にする。旧常駐クライアントとの API 互換性は維持しない。

## 利用体験

ボタンを一度押してセッションを開始する。発話終了判定、応答、聞き返し、
次の入力待ちはセッションが管理する。終了操作または無応答タイムアウトで
録音と会話を終了する。タスク変更には承認処理を使う。

入力機器と応答先は独立して扱う。将来の時計入力では、イヤホンが利用できる
場合は音声、利用できない場合はテキストで応答する。時計との通信方式は後で決める。

## 維持する境界

- タスク・習慣・スケジュール・作業記録と推定、通常のタスク通知。
- 通知からの明示操作に使う capability とタスク変更の承認。
- 会話 session、会話応答の TTS、surface SSE、planner の変更通知 SSE。
- Android アプリと CLI。CLI の `takusu agent` からも会話を開始できる。
- 会話で古いスケジュールを上書きしないための revision と coverage。
  revision は `GET /api/schedule/revision` に属し、常駐イベント評価とは独立する。
  ホーム画面・会話に必要な coverage は `GET /api/coverage` で直接読み、旧評価
  snapshot の取得には依存しない。

## 撤去した仕組み

- 常駐イベントの評価器、配信ポリシー、イベント台帳の操作・snapshot API。
- 端末登録、heartbeat、lease、resident 選出、自発発話能力・接触抑制 API。
- ウェイクワード専用の入力種別と即時承認レイヤー。明示的な音声会話の承認は維持する。
- これらの Storage 契約、SQLite / D1 / Workers 実装、専用モデルと設定。
- Android 評価アラームの予約・解除・receiver・manifest 登録、評価 UniFFI。
- mobile の旧イベント replay、評価認証情報の受け渡し、配信状態の更新。
- デスクトップアプリ、プランナーの TUI と Web UI、検証専用の音声 CLI。
- Rust / TypeScript クライアントと OpenAPI の旧 API 契約。

旧 receiver の空実装や HTTP 互換 alias は残さない。過去の評価アラームは新しい
アプリに受信先を持たず、旧 API は見つからない。旧アプリとの混在運用は対象外。

## 保存データ

SQLite 初期化では旧常駐テーブルを作成せず、既存の `devices`、`event_ledger`、
`event_delivery_claims` と `settings.device_priority` を削除する。
Worker は migration `040_remove_resident_agent.sql` で同じメタデータを削除する。
タスク・スケジュール・作業履歴・会話に必要なデータは消さない。
過去の Worker migration は適用履歴のため残し、新たな常駐機能の要件とはしない。

## 次の機能開発

1. mobile の単タップで会話開始する UX。現状の `ResidentAgentButton` は
   会話本体として残るが、長押し録音・単タップでパネル表示の旧操作が残っている。
2. 入力と応答先の分離と、会話機能を表す命名への整理。
3. 実機で開始・発話終了・応答・聞き返し・承認・中断・タイムアウトを通す。

## 常駐機能撤去時の検証記録

通常 API の認証、スケジュール変更による coverage の失効、通知 capability、
会話表示・明示 action、DB のデータ保持を回帰テストで確認する。廃止 endpoint の
一覧を固定するだけのテストは撤去し、現行の振る舞いの検証へ置き換えた。

- Nix Rust shell の workspace check / 全 target・feature の clippy / 全体の書式
  チェックが成功。Worker の `wasm32-unknown-unknown` check も成功。
- `cargo nextest run --workspace --no-fail-fast`: **1362 passed / 36 skipped**。
  schedule revision / coverage の失効、DB migration、session 再開、desktop の
  明示操作・拒否・会話表示の回帰テストを含む。
- Rust router から正式な OpenAPI を再生成。旧 `/events*`・`/devices*` と専用
  schema が消え、coverage / schedule revision / 会話 SSE が残ることを確認。
- 再生成後の TS client 型検査・lint・書式・ビルドと Vitest 8 件、web 型検査・
  ビルド、mobile lint・型検査・書式と通知 Jest 39 件は成功。
- 変更した Kotlin alarm permission module の ktlint は成功。
- Worker の全 SQL migration を SQLite 上で順番に適用し、常駐 metadata がなく、
  タスク・スケジュール・作業記録のテーブルが残ることを確認。
- DB 再初期化テストで、旧 timestamp migration が削除済み `task_work_sessions`
  を参照する既存不具合も修正。新規・更新済み DB の再初期化、通常データ保持の
  回帰テスト 2 件は成功。

追加検証では mobile の Jest 全 750 件、ktlint、JDK 21 での Android Debug
Kotlin コンパイルが成功。実際の D1 への migration 適用と実機での会話は未実施。

## 常駐機能撤去時のテスト整理

直近の移行周辺を対象に、実装の追認より利用者から見える振る舞いを検証する。
小さいテストや mock を一律に禁止するのではなく、何を壊したら落ちるかで判断する。

- 内部 scheduler / handler の mock 呼び出し照合は、実 handler と scheduler を
  通したタスク状態・通知トレイ・予約キューの検証へ変更。fake は native / HTTP
  の外部境界に置く。時差・DST などの振る舞いテストは保持した。
- desktop の固定色・アイコン値、no-panic、field copy、成功 mock の追認を整理。
  実 HTTP transport を通した明示操作・拒否・承認 session と画面への反映、
  古い操作ボタンの消去、エラーからの復旧を検証する。
- 旧 endpoint の墓標一覧、同じ空スケジュールを保存して数値だけ増やすテストを
  削除。確認済み計画の変更や未確定の現在区間が trust を失効させることを確認する。
- DB migration の保持確認は選択した SQL 列の一致から、公開 Storage 経由で読める
  タスク・推定・進捗・メモ・設定・スケジュールの保持へ強化。
- serde derive だけの往復確認を整理し、session の保存・復元後、次の会話に未回答の
  問いが実際に現れることを検証。先送りの再試行で質問を重複させないこと、削除した
  タスクの問いだけを消すことも確認する。
- TS client の無条件成功 fetch mock と呼び出し回数の照合を、HTTP 契約に違反すると
  エラーを返す fake に変更。認証、特殊文字検索、false 値、503、204 を確認する。

新テストの整備で、完了通知の自消去、別タスク・別操作の capability 実行、通知 API
障害での通常通知欠落、background 設定読込エラーの漏出、desktop の拒否を成功扱い、
操作成功後の画面未更新を修正した。

重要なテストについて一時的な故障を 8 種類入れ、意図した assertion / HTTP 契約で
失敗することを確認した（capability 整合 guard、結果通知の順序、通知無効化、起動待ち、
検索の escape、会話復元、desktop 表示反映、migration による推定値破損）。
すべての故障を復旧後、Rust 全体と mobile / TS client のテスト・静的検査を再実行し、
上記の結果ですべて成功した。
