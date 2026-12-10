---
summary: pi-seat architecture — module layout, per-turn overlay lifecycle, Pi compatibility surface, and technical decisions; DEC ids are the stable anchors cited by src and test
read_when:
  - Implementing any pi-seat module or deciding where new code lives
  - Changing the store lock protocol, refresh path, runtime overlay, or CLI runtime
  - Resolving a DEC-### id cited in code or tests
---

# pi-seat — Architecture

Id policy：`DEC-###` 是被 `src/` 與 `test/` 直接引用的 stable anchors — append-only，永不 renumber。行為契約（REQ / AC）在 [specs/behavior.md §Summary](./specs/behavior.md#summary)。

## Module layout

單一 TS monorepo（bun + TypeScript）：`src/store`、`src/usage` 為純模組，`src/extension` 與 `src/cli` 是兩個薄入口，共用前兩者。credential lifecycle 層（`storage.ts`、`runtime-auth.ts`、`oauth.ts`）改作自 pi-accounts（MIT，attribution 見 NOTICE）。

## Per-turn overlay lifecycle

Pi 一次 agent loop 可有多個 turn，tool continuation 可能騎在過期或已切換的 credential 上——只在 `before_agent_start` sync（上游 pi-accounts 的做法）不滿足 [REQ-004](./specs/behavior.md#req-004-fail-closed-runtime-application)。本專案的 async `turn_start` handler 每個 turn 執行 selection → locked refresh → toAuth → overlay → verify；任一步失敗（含 sentinel 安裝自身）先 `ctx.abort()`，再 best-effort 安裝 sentinel。

`session_start` 也跑同一條序列（`syncIdle`，AC-033），因為 extension 可以在任何 turn 之前直接呼叫 model。新 session 第一個 prompt 之前的 slash command 就是例子：它從 `ctx.modelRegistry` 取 credential，只在 `turn_start` 套用的話，它拿到的是 Pi 內建的 `auth.json` login。`session_start` 沒有 turn 可以中止，所以兩個 provider 都走非致命路徑。之後每個 `turn_start` 照常重新同步，所以 session 開始時套上的 overlay 不需要撐到整個 session。

Abort 的範圍綁在 `ctx.model?.provider`：兩個 provider 照樣每個 turn 同步（overlay 保溫、block 記錄、sentinel 安裝全部不變），但只有 active model 所屬的 provider 失敗才偷走這個 turn，其餘走非致命的 notify。這是 REQ-004 的範圍限定而非退讓：失敗的 provider 下一次被選中時的保證逐字不變，而 dead grant 不再擋住根本不需要它的 turn。`ctx.model` 無法辨識時退回「任何失敗都 abort」的保守默認。

`ctx.model` 並非這個判斷的完美來源，而 Pi 0.84.2 沒有更好的：agent loop 用的是 `prepareNextTurn` 凍結進 config 的 model snapshot（`agent-loop.js` 的 `streamAssistantResponse(currentContext, config, …)`），而 `ExtensionContext.model` 是 live 的 `agent.state.model`（`agent-session.js` `_installAgentNextTurnRefresh`）。圖上它們只在同一個 `turn_start` 內有人切模型時分岔——比 seat 更早載入的 extension、或 RPC client。`before_provider_request` 本來是正確的 seam，但 0.84.2 的 `onPayload(payload, _model)` 把 model 丟掉了，extension 拿不到 provider。

因此非致命路徑不依賴這個判斷正確：它只在 sentinel 確實裝上去（含 read-back 驗證）時才放過 turn，否則升級為 abort（AC-032）。判斷错了的代價因而是一個 401——sentinel 是不可能通過認證的字串——而不是請求騎在過期或錯誤的帳號上。Residual risk 是訊息品質：這種 turn 會以 provider 的 401 失敗，而非 seat 自己的 fail-closed 訊息。

Overlay 只存在於 parent 自己的 runtime。每個 request 實際取得 credential 的地方是 seat 註冊的 provider（[DEC-013](#dec-013-seat-auth-rides-a-registered-provider)）：它的 auth hook 在 request 當下呼叫 coordinator 的 `requestAuth`，與 per-turn 序列共用同一份 selection、refresh、block 與 redaction。Parent 裡兩者結果一致，overlay 對 auth 正確性是冗餘的；pi-subagents 的 foreground child 沒有 overlay，只靠這條路。

Selection resolution 是本專案唯一的新核心邏輯：`env pin > store default > Pi built-in`，pin（含 alias→label 解析）在 extension init 讀一次 `PI_SEAT`，天生 session-scoped。

## Pi compatibility

Runtime overlay 依賴 Pi 內部 `ModelRuntime.setRuntimeApiKey/removeRuntimeApiKey`（非公開 ExtensionAPI）：以 structural cast 從 `ctx.modelRegistry.runtime` 取得 active runtime，startup 做 feature detection，缺失時 fail-closed 並提示版本不相容。Pi upgrade 是已知 residual risk——private API 無相容性保證。

Per-request provider（[DEC-013](#dec-013-seat-auth-rides-a-registered-provider)，AC-034）依賴的表面，在 Pi 0.84.2 與 1.2.0、pi-subagents 0.78.0 上都已實證：

- 公開：`pi.registerProvider(provider: Provider)` / `pi.unregisterProvider(id)`，以及 pi-ai 的 `Provider` 介面（`auth.oauth` 的 `refresh` / `toAuth`、`auth.apiKey` 的 `check` / `resolve`）。
- 外部契約：pi-subagents 的 `inheritParentProviders`（`child-session.js`）把 parent 的 `getRegisteredNativeProvider()` 物件原樣註冊進 child runtime。同一個 process、同一個物件，closure 一併帶過去，所以 child 沒載入 extension 也問得到 seat。
- pi-ai `resolveProviderAuth` 的「stored credential owns the provider」：`auth.json` 有 OAuth entry 時，Pi 先在自己的 file lock 內呼叫 `auth.oauth.refresh`，再呼叫 `auth.oauth.toAuth`；沒有 entry 時走 `auth.apiKey.resolve`。Seat 必須三個 hook 都接，只接 `apiKey` 的話，`auth.json` 裡的死 grant 仍會先被 refresh。
- `CredentialStore.modify` 的 callback 回傳 `undefined` 表示「不改變 entry」（`AuthStorage.modify` 實證不寫檔）。Seat 擁有 provider 時，`oauth.refresh` 就回傳 `undefined`。這違反 `OAuthAuth.refresh` 宣告的回傳型別，是整個設計最脆弱的一點：Pi 若改成「空值即登出」，seat-owned provider 會變成未設定，表現是 fail-closed 而非退回 `auth.json`。
- 私有：`ModelRuntime.builtins`（structural cast 讀取）。Seat 包的是 Pi 自己會用的那個 instance，remote-catalog wrapper 在內、`models.json` override 尚未套用，所以 override 仍只在 seat 之上 compose 一次。缺少這個 slice 時不註冊，parent 仍由 overlay 保護，child 退回修正前的行為。
- Pi 在 `/reload` 時不清除已註冊的 provider，所以 seat 在 `session_shutdown` 歸還。
- 私有：pi-tui `Input` 的 `cursor` 欄位（masked API-key 輸入用來畫游標，`src/extension/secret-input.ts`）。`Input` 沒有公開的 cursor accessor；欄位不存在時退回「游標在尾端」，只影響游標顯示，不影響輸入的值。
- pi-ai 的 Anthropic transport 只看 key 的前綴決定 auth 形式（Pi 1.5.0 `anthropic-messages.js` `isOAuthToken = apiKey.includes("sk-ant-oat")`）：OAuth token 走 Bearer + Claude Code identity，其他字串走 `x-api-key`。API-key profile（[DEC-015](#dec-015-api-key-profile-是-schema-v1-的第二種-credential)）靠的就是這一點，seat 不需要也無法告訴 transport credential 的種類。
- pi-ai 的 Anthropic OAuth client 以 `mergeHeaders({…, "user-agent": "claude-cli/<pi 常數>", "x-app": "cli"}, model.headers, optionsHeaders)` 組 header（Pi 1.5.1 `anthropic-messages.js` `createClient`），`optionsHeaders` 來自 request auth 的 `headers`，所以 seat 的 `user-agent` 最後寫入。`mergeHeaders` 是 `Object.assign`，只認完全相同的 key，seat 因此用與 pi-ai 相同的小寫 `user-agent` 直接取代那個 entry（[DEC-017](#dec-017-anthropic-oauth-的-claude-code-版本由-seat-覆寫)）。

## Decisions

### DEC-001: Adapt pi-accounts, not depend on or PR to it

- Choice: 把 pi-accounts 的 storage / runtime-auth / oauth 三層 vendor 進來改作，保留 MIT attribution。
- Alternatives: (a) 直接依賴 `@narumitw/pi-accounts` 並包一層；(b) 上游 PR 加 env pin。
- Rationale: (a) 它的 store schema、`/accounts` UI 與全域 `active` 都不符需求，包一層要對抗的比重寫的多；(b) env pin 或許可上游，但 seat 命名、aliases、CLI、usage 完全是本地需求。改作讓我們擁有整條 credential 路徑。上游修 bug 時手動 cherry-pick。
- Satisfies: REQ-001, REQ-004, REQ-005。

### DEC-002: Selection resolution — env pin 讀一次；`use` 一律持久化

- Choice: extension init 時解析 `PI_SEAT`（含 alias→label，一次解析不重解析）存為 immutable session pin。`/seat use` 在任何 session 都寫入 global default；目標 provider 有 pin 時照樣寫入，並提示「default 已更新，本 session 維持 pin」；未 pinned 的 provider 立即套用新 default。
- Alternatives: 每 turn 重讀 env 或重解析 alias（mid-session rename 會靜默 retarget 既有 pin，違反 pin 的 immutability；dangling 情況由 per-turn profile lookup 的 fail-closed 涵蓋）；pinned session 拒絕 `use`（違反「use 寫 global default」的語意，且擋住在 Codex pin 下更新 Anthropic default）。
- Satisfies: REQ-002, REQ-003。

### DEC-003: Store schema v1 與 lock protocol

- Choice: 單檔 `seat.json`：`{ version: 1, providers: { <id>: { default?: label, profiles: { label: credential }, aliases: { alias: label } } } }`。own-property 存取（label 是使用者輸入，防 `__proto__`）、0600、O_NOFOLLOW、atomic rename、`proper-lockfile`（與 Pi 同一套 lock 函式庫，但鎖自己的檔案）。
- Credential 有兩種形狀（OAuth grant 與 Anthropic API key），見 [DEC-015](#dec-015-api-key-profile-是-schema-v1-的第二種-credential)。
- Alternatives: 沿用 claude-profiles.json 格式（無 provider 維度、identities 欄位已無用途）。
- Satisfies: REQ-001, REQ-005, REQ-007。

Lock protocol（所有 process 必須一致；實作在 `src/store/storage.ts`）：

- `realpath: false`（預設 `realpath: true` 在 target 不存在時 ENOENT，first-create 會炸；Pi 自身的 auth-storage 同樣設定）。
- 統一 `stale` / `update` 參數與 lock path，sync 與 async 路徑共用同一組常數。
- Mutator 在取得 lock 後對 lock 內讀到的內容重查條件（lock 內 re-check）。
- Temp file 以 0600 / O_EXCL 建於 `dirname(seat.json)`，同 volume rename 完成 atomic write；讀取端 O_NOFOLLOW 並拒絕非 regular file。
- Foreign files（`auth.json` 等非本專案所有的檔案）走獨立的 no-lock、no-chmod、O_NOFOLLOW 唯讀快照，永不寫入。

Ownership fencing——lock compromised 後禁止 commit，失鎖狀態下寫入會覆蓋另一 process 的 rotated credential。fence 的證據與位置：

- 取得 lock 時對 lock directory 開一個 `O_DIRECTORY | O_NOFOLLOW` fd 並記錄其 `(dev, ino)`。持有的 fd 讓 kernel 保住這顆 inode，後繼者重建的 lock 不可能拿到同一顆——單純快照 inode 號碼的做法會被 inode-recycling filesystem（ext4/tmpfs）擊敗；APFS 從不回收，所以那種 fence 只在 Linux 上失效。
- Commit 就是 rename，所以 ownership 在 `renameSync` 前一刻重驗，而不是在更早的 temp-file 寫入前——寫入中被暫停的 writer 正是 takeover 要競爭的對象。驗證 = fd 的 `nlink == 0` 檢查（filesystem 有回報移除時的直接訊號）加上 lock path 的 `lstat` 與記錄的 `(dev, ino)` 比對（跨 filesystem 的守門）。ownership 無法證明即視為已失去，commit 拒絕。
- Release 同樣 ownership-aware：lock 已不是我們的時，跳過目錄移除，只清掉 proper-lockfile 的 bookkeeping（它的 exit handler 會 rmdir 每個仍註冊的 lock，否則一個拒絕 commit 的 process 退出時會刪掉後繼者的 lock，讓第三個 writer 在其 commit 中途進場）。
- Lock directory 必須保持空——proper-lockfile 以 non-recursive rmdir release，任何內容物都會 ENOTEMPTY 並讓之後所有 writer deadlock。

### DEC-004: CLI runtime 與 width 計算

- Choice: CLI 以 bun 直跑 TS（shim: `#!/usr/bin/env -S bun --no-env-file --config=/dev/null`，兩個 flag 的原因見 DEC-018）；cell width 自行移植 Python 的 `cell_width`（East Asian W/F = 2，Ambiguous = 1，約 30 行 + 對照測試），不引入 string-width 或 pi-tui 依賴。
- Rationale: NFR-001 的啟動預算容不下重依賴；Ambiguous=1 的行為必須與 Python 版完全一致，第三方套件對 Ambiguous 的處理不受控。
- Satisfies: REQ-006, NFR-001。

### DEC-005: CLI 對 store credential 有 refresh 權，對 auth.json 沒有

- Choice: CLI 的 usage 流程對過期 store credential 走 REQ-005 的 locked refresh；auth.json 的內建登入 credential 一律不碰（讀都用唯讀快照，過期只提示）。
- Rationale: store grant 是我們獨佔的，refresh 安全；auth.json 的 grant 是 Pi 的，動它就回到 Python seat 的整套 attribution 地獄。
- Satisfies: REQ-005, REQ-006。

### DEC-006: 部署形態

- Choice: repo 常駐 `~/Developer/ohlulu/pi-seat`；本機 dogfooding 以 local package path 載入（settings.json packages 條目）；對外發佈 npm `pi-seat`（`pi install npm:pi-seat`），Pi 套件以 peerDependencies `*` 由 pi runtime 提供（同 pi-accounts pattern）。發佈程序見 [RELEASING.md](./RELEASING.md)。
- **CLI 是選配，不是安裝的一部分**：extension 對 `src/cli/` 零 import（`spawn` 只有兩處：`open-browser.ts` 的 OAuth 開瀏覽器，以及 `usage/agy.ts` 的 `agy usage --json`（DEC-018）），且功能面完全對等——login / use / rm / rename / status / whoami / usage 兩邊都有。唯一的例外是 banked reset：只能在互動式 view 使用，CLI 只顯示張數（[DEC-014](#dec-014-banked-reset-是-view-的-inline-state)）。CLI 只多兩件 extension 結構上做不到的事：`--plain` / `--json`（NFR-001 的 prompt segment 用途，`--plain` 與 `--json` 在 extension 裡一次都沒出現），以及不開 session 查額度。
- 取得 CLI 的建議方式是 link `pi install` 已經放好的 `~/.pi/agent/npm/node_modules/.bin/seat`（實測存在且可執行，shebang 見 DEC-004），而不是 `bun add -g pi-seat`——後者會下載同一個套件的第二份拷貝，唯一產出只是一個落在 PATH 上的 symlink，之後兩份都要各自更新。Pi 不把自己的 `.bin` 整個加進 PATH 是對的：那裡還有 `acorn`、`jiti`、`yaml` 這些傳遞依賴的 bin，整包曝露會污染 shell。README 也不得假設 `~/.pi/agent/bin` 存在或在 PATH 上——那是 operator 自訂目錄，實測兩台機器的 PATH 設定就不一致。
- History: 原判斷「不發 npm（個人工具，發佈成本無收益）」，後由使用者拍板改為發佈。README 原本把 `bun add -g pi-seat` 與 `pi install` 並列為必要步驟，2026-08 改為選配：對只在 pi session 裡用 `/seat` 的使用者，那一行是純粹多餘的。

### DEC-007: In-session usage view 復用 usage 純模組

- Choice: `/seat`（無參數）、`/seat status` 與 `/seat usage` 在 TUI 開 `ctx.ui.custom()` component（`src/extension/usage-view.ts`），直接吃 `src/usage` 的 cells/layout/render 輸出；`esc`/`q` 關閉。非 TUI（`ctx.mode !== "tui"`，不用 `hasUI`）退回文字。
- 呈現：overlay（`{ overlay: true, overlayOptions: { anchor: "center", width: 76, margin: 1 } }`），由 `src/extension/usage-overlay.ts` 包住 view，負責框線與捲動。原本 view 取代 editor 的位置，比終端機高時底部直接被切掉：100×22 實測，最後兩條 meter 與按鍵說明都看不到，PgUp/PgDn 只捲對話紀錄。pi-tui 不會捲 overlay，`maxHeight` 只是從底部切掉多的列、連框線一起切（ask extension 實證），所以 overlay 依 `terminal.rows` 自己限制高度並捲動 body。View 以 `parts(width)` 交出 body、固定的 footer（狀態列、legend 或 reset flow）與選取帳號的列範圍；`buildRows` 由同一份 parts 組成，所以既有 render probe 與測試仍覆蓋全部內容。捲動判斷在每次 input 時都用上次的寬度重新量測，因為 Pi 在下一個 tick 才 render，按鍵可能比畫面快。跟隨游標以「選取 index 變了」為條件，再加上「選取範圍從 body 消失就重新跟隨」，因為 refresh 會先清空帳號，同一個 index 回來時單看 index 會以為沒動。滾輪可以把游標捲出畫面，所以 overlay 在轉交 `enter`／`x`／方向鍵之前先檢查選取是否可見；agy 列的游標恢復改用 `move()` 清掉的旗標，不再從 index 推斷使用者有沒有動過。滑鼠滾輪走 `handleMouse`；repo 編譯時用的 Pi 0.84 型別還沒有這個 API，所以 event 以結構型別宣告。
- 呈現的 Alternatives：(a) 維持 inline，只補捲動：view 仍然佔掉 editor 的位置；(b) pi-tui 的 `ScrollView`：它的 viewport 高度來自 Pi 的 layout tree（`updateLayout`），而 footer 必須固定在框內、不跟著 body 捲。
- 守則（來自 pi.md 實證 gotchas）：spinner 重繪必須回傳 `dispose`；view 開啟中不另開 nested UI；寬度安全走既有 `fit`/`cell_clip`，並以 render probe 掃 width 2–200 驗證無 row 溢出（含固定 chrome 字串）。
- Alternatives: statusbar 常駐元件（資訊密度不夠，且佔永久螢幕空間）。
- Satisfies: REQ-010。

### DEC-008: Report chrome 由一個 stateful row assembler 產出

- Choice: provider section header 與帳號 block 的組裝集中在 `src/usage/report.ts` 的 `UsageReportRows`：`account()` 回傳一個帳號的列，順手補上它所開啟 section 的 header；`rest()` 補上沒有任何帳號開啟的 section。
- Rationale: 兩個呼叫端的形狀不同——CLI 邊拿到邊印，沒辦法往前看哪一個帳號開啟了 section；view 每次 render 都拿到完整陣列。純函數只能服務後者，兩邊各自追蹤 “上一個 provider” 則是兩份會漂移的狀態機。一個只往前走的 cursor 兩者都能用：CLI 建一個並串流到底，view 每次 `buildRows` 建一個並一次走完（`buildRows` 本來就被 width cache 包著）。
- Section 本身（`usageSections`）是 store snapshot 的純函數，與 fetch 路徑脫鉤：view 能在第一幀就畫出 header，且無帳號可測的 provider 不會因為沒有 account event 而消失。
- Ordering 排在 walk 而不是輸出：`collectUsage` 把 effective selection 排在該 section 之首，所以它是第一個被收割、第一個畫上畫面的帳號（DEC-011 之前也同時是第一個發出請求的；併發之後全部同時發車，順序由收割決定）。
- 寬度：section title 與 rule 是 DEC-007 口徑中的 “constant chrome”，rule 以 `layout.width - 1` 產生並走同一條 `emitLine` 剪裁；render probe 的 2–200 掃描涵蓋它們。
- Satisfies: REQ-006, REQ-010。

### DEC-009: Selection gutter 全數帳號均攝；liveness 改為衍生

- Choice: view 的選取標記是左側 2 欄 gutter（選取畫 `▌` + cyan，其餘留空），**所有**帳號列都攝這 2 欄；section header 不攝。帳號列以 `planLayout(width - cells)` 排版，標記才能安全前置。
- Alternatives: （a）真的外框（左右各 2 欄）；（b）只把選取列反白、不加 gutter。
- Rationale: Pi 自己的 `SelectList`（`docs/tui.md` Pattern 1）用 `selectedPrefix` + accent，`DynamicBorder` 框的是整個 dialog 而非單項——gutter 才是 host 的語彙。橫向代價也實量過：`planLayout` 的 tier 邊界在 60 / 43 / 38，2 欄把它們推到 62 / 45 / 40（AC-011b 的 ≥ 40 保證對應 `planLayout(38)`，仍在安全側），外框的 4 欄則不劃算。只給選取列 gutter 是錯的：游標一移，整片 bar 就左右跳。方案（b）零成本但單靠顏色傳達選取，單色終端失效。
- `UsageAccount.live` 隨之移除，改為 `isLive(sections, account)` 在 render 時推導。View 能在 meters 已在螢幕上時改寫 default，而 fetch 時凍結的 flag 會讓點留在剛切走的帳號上直到整份重拿。順帶修正一個 `--json` 邊界：`active` 現在報 selection 所**命名**的 label，而非「有回應的那個」——dangling default 下回 null 會被讀成「built-in 生效」，但 runtime 實際是 fail-closed。
- Ordering 不在切換後重排：重排會把區塊從游標底下抽走。與 DEC-008 的「ordering 是 walk 的決定」一致：順序屬於那一次 walk，下一次 refresh 才收斂。
- 範圍停在 `use`：`rm` / `login` 需要巢狀 UI，而漏帶 `{ overlay: true }` 的巢狀 `ctx.ui.custom()` 會讓 base component 的 promise 永不 resolve（pi.md 實證 gotcha，無法從 session 內救回）。
- Satisfies: REQ-010。

### DEC-010: Key 辨識一律走 pi-tui 的 `matchesKey`

- Choice: view 的所有按鍵判定（esc / q / ↑ / ↓ / j / k / enter / r / x / y / n）呈給 `@earendil-works/pi-tui` 的 `matchesKey` 與 `Key`，不自己比對 escape sequence 字串。pi-tui 因此進入 peerDependencies / devDependencies（同 DEC-006 的 Pi 套件 pattern，由 pi runtime 提供）。
- Rationale: Pi 在啟動時以 flags `1|2|4` 協商 Kitty keyboard protocol（pi-tui `Terminal.queryAndEnableKittyProtocol`）。協商成功的終端上，esc 以 `esc [ 27 u` 抵達、enter 以 `esc [ 13 u` 抵達，且 `\n` 不再是 enter 而是 shift+enter。手寫的 `data === "\x1b"` 在這些終端上全數失效，`matchesKey` 則同時涵蓋 legacy、application-cursor、modifyOtherKeys 與 CSI-u。
- 這是一條 smoke 節目上的盲點：tmux 不協商 Kitty protocol，所以 `scripts/smoke-usage-view.sh` 無論如何都是綠的。覆蓋靠的是 `usage-view.test.ts` 裡對兩種 encoding 都斷言的 regression test（以 `setKittyProtocolActive` 切換）。
- Satisfies: REQ-010。

### DEC-011: Usage walk 分兩階段——credential 序列、endpoint 併發

- Choice: `collectUsage` 先以 store snapshot 算出 walk order（`planSlots`，無 I/O 無 lock），然後：**Phase 1 序列**逐個 `prepareProfile` 把 credential 迫新；**Phase 2 併發**一次發出所有 usage endpoint 請求，再依 walk order 逐一 await 並 emit。每個 promise 在**發車當下**就掛上 rejection handler。
- Alternatives: (a) 全程逐帳號 await（原實作）；(b) **全程併發**（refresh 與 fetch 一起發車）；(c) 依 settle order emit；(d) 加 usage response cache（TTL）。
- Rationale: (a) 總延遲是所有 round trip 的**總和**，隨 profile 數線性成長——實測 4 個帳號各 ~540ms 共 ~2.2s，而本機運算只佔 ~30ms；兩階段化後 ~0.9s。(b) **會 self-deadlock**，見下一條。(c) 破壞穩定 render order，AC-011a 的 golden fixtures 釘死它，DEC-009 的游標也需要穩定序列。(d) usage meter 是 freshness-critical 顯示——它回答的就是「現在還剩多少額度」，TTL 內任何 session 燒 token 都會讓快取說謊，而那對 TTL 不可觀測；且 cold path 一樣慢，還多一個存放 account-identifiable 資料的檔案要對齊 DEC-003 的整套保護。瓶頸是序列化不是重複查詢，所以只修序列化。
- **Phase 1 為何必須序列（這是本條的核心）**：`backend.read` 以 `acquireLockSyncWithRetry` **同步**取 lock（`Atomics.wait` 自旋，`DEFAULT_SYNC_LOCK_TIMEOUT_MS` 5s），而 `withLockAsync` 在 refresh 的網路往返期間**持續持有** lock（AC-009、single-flight 要的就是這個）。兩者重疊時：第二個 profile 的同步取鎖**凍住 event loop**，而持鎖那方的 refresh response callback 正需要這條 event loop 才能完成並釋放——雙方卡死，直到 5s timeout。實測：兩個 profile（一過期一新鮮）全程併發 → 10.3s 且第二個帳號 `Lock file is already being held`；兩階段 → 309ms 雙方正常。「fast path 不取鎖」是錯的：`ensureFreshProfile` 的 fast path 確實不進 `withLockAsync`，但它走 `backend.read`，而讀取路徑本身就取 lock（見 DEC-003 與 REQ-002 的 AC-020）。
- Phase 1 在 extension 裡還要和 request auth 錯開：每個 profile 的 `prepareProfile` 都是 process 共用 `StoreSchedule` 上的一個 task（[DEC-013](#dec-013-seat-auth-rides-a-registered-provider)）。
- Phase 2 可以併發：`fetchPreparedUsage` 只拿已備好的 credential 打 endpoint，不碰 store、不取鎖。`builtinUsage` 讀的是 `auth.json` 的獨立唯讀快照（不是 seat.json 的 lock），同樣安全。
- Ordering 不變：effective selection 仍排在 section 之首，仍是第一個 emit 的帳號（DEC-008、DEC-009 的既有語意）。
- Unhandled-rejection hazard: 收割是依序 await，若前面的帳號 reject，後面仍在飛的 promise 就永遠不會被 await。`builtinUsage` 確實可能 reject——它在自己的 try block 外呼叫 `readForeignFileNoFollow`，遇到非 regular `auth.json` 會 throw。因此 handler 必須在發車時就掛上，錯誤留到它在序列版中原本會浮出的位置再 re-throw。
- Regression 鎖在 `test/usage/report.test.ts`，且必須用**真的** `FileSeatStorageBackend`——這個 deadlock 是 file lock 的性質，`InMemorySeatStorageBackend`（其他 collectUsage 測試用的）絕對看不到。三個測試同時釘住兩個相反約束：refresh 不可重疊、endpoint 必須重疊、順序不變。
- Satisfies: REQ-006, REQ-010。

### DEC-012: Pace 以顏色表達，不在 bar 上加 marker

- Choice: burn-rate 判定（[REQ-011](./specs/behavior.md#req-011-pace-coloured-meters)）只改 `meterLine` 的顏色，不在 bar 上畫 pace marker、不加投影文字欄位。純邏輯放 `src/usage/pace.ts`（clock-injected、無 I/O），`render.ts` 負責 verdict → 顏色與無 verdict 時的退回。
- Alternatives: (a) openusage 的做法——在 bar 上畫一根 elapsed-fraction 的細直線；(b) 在 reset 欄位後追加 `~127% at reset` 之類的投影文字。
- Rationale: (a) **在 cell 網格上會摧毀它要標示的資訊**。實測 width 60（barW=14）、weekly 39%：填色 5 格、tick 落在第 4 格，換上 `│` 之後 bar 看起來剛好停在線上，而真相是它已經越線——「填色與 tick 相鄰」正是最需要看清楚的臨界狀況。改用濃度字元（填色區 `▓`、空白區 `▒`）可以保住邊界，但解析度仍是 barW=20 時一格 5%、barW=10 時一格 10%，只能當粗略提示。(b) width 100 的行確實還有 34 格空著（bar 封頂在 `BAR_MAX`），塞得下投影文字，但那會在部分寬度打破 AC-011a 的 Python parity，得另立 opt-in 開關才能維持可證性。顏色兩個問題都沒有：不佔格、不改 layout，而 golden fixtures 全是 `color: false`，parity 逐 byte 不動。
- 代價：mono 終端與 `NO_COLOR` 拿不到這個訊號。可接受——它是疊在已經印出來的百分比上的判讀輔助，不是唯一資訊來源。
- Claude 的窗長靠 `group` 推斷（`session` → 5h、`weekly*` → 7d），因為 live payload 實測沒有 duration 欄位；openusage 同樣寫死這組值。這是整個功能唯一的假設，認不出來的 limit 不猜、退回絕對門檻。
- 門檻與 guard 沿用 openusage 的 `Pace.swift`（MIT，attribution 見 NOTICE），一處刻意放寬：near-empty distrust guard 對 yellow 也生效，不只 red。openusage 的 bar 旁有解釋文字，誤判的黃還有話可說；這裡顏色就是全部的訊息，安靜的誤導仍然是誤導。
- Satisfies: REQ-011。

### DEC-013: Seat auth rides a registered provider

- Choice: `session_start` 時，為每個 seat-managed provider（`anthropic`、`openai-codex`）註冊一個 native `Provider`，包住 Pi 當下持有的那個（另一個 extension 的 native 註冊，否則是 `builtins` 裡的內建）。Models、streaming、login 與 catalog refresh 仍是 base 的；只有 auth hook 先問 coordinator。Seat 擁有 provider 時：`oauth.refresh` 回傳 `undefined`（Pi 的 grant 不動），`oauth.toAuth` 與 `apiKey.resolve` 回傳 seat 的 request auth，`apiKey.check` 只用 ownership 回答，所以 availability check 不會觸發 refresh。不擁有時全部委派給 base（AC-006）。`apiKey` 一律存在：只透過 seat login 的 Codex 在 `auth.json` 裡沒有 entry，只有這條路徑找得到 seat。Per-turn overlay 保留。
- Alternatives: (a) monkey-patch `ModelRuntime.create` 或 `AuthStorage`；(b) 改 pi-subagents，讓它把 runtime key 傳給 child；(c) legacy `ProviderConfig` 註冊；(d) 在 extension factory 階段直接包 pi-ai 的內建 provider；(e) 既然 request 已經經過 seat，就拿掉 per-turn overlay。
- Rationale: (a) 是覆蓋全域的 patch，會影響每個 runtime，也明確被排除；(b) 不在本 repo 的範圍，而且只修一個 host。(c) 的 `apiKey` 只是靜態 config 值（literal、`$ENV`、`!command`），沒有 per-request hook，而 `auth.json` 的 stored credential 仍然優先。(d) 會失去 Pi 外包的 remote-catalog（pi.dev 的新 model 就不會出現），且需要 jiti 下不可靠的 subpath import，所以改為在 `session_start` 從 runtime 取 base。(e) Overlay 仍然負責三件 provider 做不到的事：在 request 之前就中止 turn 並顯示 seat 的訊息（AC-007/008/031/032）、Codex WebSocket invalidation（REQ-009，需要 session id），以及 provider 裝不上去時的 fallback。在 happy path 上它對 auth 正確性是冗餘的，縮減它是另一件事。
- Lifecycle: 即使有 startup error 也註冊，讓 child 帶著該錯誤 fail closed，而不是退回 `auth.json`。`session_shutdown` 歸還：還原另一個 extension 的 native provider，否則 unregister。上一個 instance 殘留的 wrapper 會被拆開，不會被包兩層。
- Serialization: 同一個 process 裡並發的 child 會同時走到 store，而同步 lock 讀取撞上另一個正在 refresh 的 async lock，就是 DEC-011 的 event-loop deadlock（實測：拿掉 queue 後兩個 child 卡滿 5s，以 `Lock file is already being held` 失敗）。Pi 在 streaming 期間也會直接執行 extension command，所以 `/seat` 的 read 與 mutation、usage view，以及 usage walk 的 Phase 1 refresh，同樣會和 child 的 refresh 重疊（實測：`/seat whoami` 與 `/seat use` 撞上持鎖中的 child，卡 5s 後失敗）。因此整個 extension process 共用一個 `StoreSchedule`（`src/store/scheduler.ts`，在 `index.ts` 建立）：coordinator、request auth、command、view 的每一次 store 存取各自是一個 task。粒度刻意放細：usage walk 每個 profile 一個 task，OAuth login 的瀏覽器往返、confirm 對話框與整個 view 都不在 task 內，否則一個開著的 view 會擋住所有 request。Task 內不得再等待同一個 schedule 的 task，否則就是自己等自己。Overlay 的套用因此必須在 task 外：`setRuntimeApiKey` 會觸發 Pi 的 availability check，它又呼叫 wrapper 的 `owns`（一樣實測過）。CLI 是獨立 process，usage walk 本來就是序列執行，不需要 schedule。
- Limits: 另一個 extension 若對同一個 id 註冊了 `ProviderConfig`，native 註冊會靜默把它丟掉，所以 seat 保留它並在 session start 提示。該 provider 的 child 繼承那份 config，auth 由它決定（config 自訂了 oauth 或 apiKey 就用它的，否則才落到 Pi 內建登入），seat 不保證 child 用哪個 credential；parent 仍由 overlay 保護。Codex WebSocket 不在 request 層失效：child 開的 socket 在 child 存活期間都用開啟時的 credential。失敗訊息由 Pi 包裝：`OAuth auth derivation failed for anthropic: seat: anthropic auth failed — …`（`ModelsError` 保留 cause）。
- Satisfies: REQ-004, AC-034。

### DEC-014: Banked reset 是 view 的 inline state

- Choice: [REQ-012](./specs/behavior.md#req-012-banked-reset-from-the-usage-view) 的確認是 `UsageView` 內部的 state machine（`checking → confirm → redeeming`），畫在 legend 的位置。Provider 的 wire contract 集中在 `src/usage/resets.ts`：它跟 `fetch.ts` 一樣是 Pi-free 的 transport 層，對外只給兩個 provider 共用的 `ResetOffer` / `ResetOutcome`。Claude 的所有 request 改帶 Claude Code 的 identity（`CLAUDE_CLI_USER_AGENT` + `x-app: cli`）。
- Alternatives: (a) 巢狀 `ctx.ui.custom(…, { overlay: true })` 確認框；(b) 獨立的 `/seat reset` 指令與 CLI 對等指令；(c) Claude 只顯示張數、不做 redeem；(d) 不帶 `credit_id`，讓 Codex server 自己挑；(e) 確認直接讀 meter 上的張數，不重新 lookup。
- Rationale: (a) 帶上 `overlay: true` 確實能避開 pi.md 的 hang gotcha，但 component 就不再是 Pi-free，測試得模擬兩層 UI；inline state 只是多幾列 rows，而且直接覆蓋在既有的 render probe 裡。(b) 使用者選擇的介面是 view；指令版之後要加也只是 `resets.ts` 的另一個 caller。(c) 使用者選擇兩個 provider 都做，接受 Claude claim 只能靠 mock 驗證（實作當時兩個 Anthropic 帳號都是 `no_grant`）。(d) 確認必須指名實際會被消耗的那一張，而且最早到期的先用才不會浪費。(e) 張數可能是幾分鐘前的，且 meter payload 沒有 credit id。
- Wire contract 來源：Codex 讀 openai/codex 原始碼 `codex-rs/backend-client/src/client/rate_limit_resets.rs`（`GET wham/rate-limit-reset-credits`、`POST …/consume` 帶 `{redeem_request_id, credit_id}`、回 `{code, windows_reset}`）。Anthropic 讀 Claude Code 2.1.280 binary 的 `/limit-reset` 指令：`/api/oauth/usage?cedar_ember=1` 的 `cedar_ember` 區塊（`grants[]`、`next_grant_id`、`at_limit`、`ineligible_reason`），`/api/oauth/profile` 的 `organization.uuid`，以及 `POST /api/organizations/{org}/reset_rate_limits` 帶 `{program: "cedar_ember", grant_id, request_id}`、回 `{result, reason, resets_left, cleared}`。兩邊都沒有公開文件，所以每個欄位都以 defensive 方式 parse，認不得的結果一律當成曖昧（`not confirmed`），而不是當成拒絕。
- Identity：實測以舊的 `claude-code/2.1.69` UA 打 usage 會拿到 `ineligible_reason: "surface"`，改成 Claude Code 的 UA 與 `x-app` 之後 `event_props.surface` 是 `claude_code_cli`。Server 也有 `cli_version` 這個 ineligible reason，所以版本常數會過期；過期時 lookup 會說「update pi-seat」。這也是冒充 first-party client，Pi 自己的 Anthropic OAuth 路徑本來就是這樣運作；風險是 Anthropic 未來把這條路關掉。
- REQ-001 的放寬：built-in login 的 redeem 只是拿 `auth.json` 快照的 access token 送一個 POST，不 refresh、不寫檔，與 usage snapshot 屬於同一種唯讀使用；DEC-005 的「auth.json 是 Pi 的 grant」不變。
- Concurrency：只有 credential 準備碰 store，以一個 `StoreSchedule` task 執行（DEC-013）；lookup 與 redeem 是純網路，在 task 外。
- Satisfies: REQ-012, REQ-001, REQ-010。

### DEC-015: API-key profile 是 schema v1 的第二種 credential

- Choice: `SeatCredential` 改為 discriminated union：既有的 `{ type: "oauth", refresh, access, expires, … }`，加上 `{ type: "api_key", key }`，只允許出現在 `anthropic`。Store 維持 `version: 1`。Coordinator 的 `resolveSeat` 對 API-key profile 跳過 refresh 與 `toAuth`，直接回 `{ apiKey: key }`；之後的 overlay、sentinel、per-request provider 都不分種類。Wrapper 的 `apiKey.check` 回報被選中 profile 的 credential type。Login 由 `src/extension/api-key.ts` 驗證（prefix + `GET /v1/models`），extension 用包住 pi-tui `Input` 的 masked component 讀 key，CLI 從 stdin 讀並關閉 echo。
- Alternatives: (a) 在 `models.json` 另立一個 `anthropic-console` provider；(b) store 升到 `version: 2` 並附 migration；(c) 只在有 API-key profile 時寫 v2；(d) key 走 Pi 內建 `ctx.ui.input`，或只在 CLI 輸入；(e) 只做 prefix 檢查。
- Rationale: (a) 使用者否決：model id（`anthropic/claude-*`）與所有既有 model 設定會分裂成兩套，切換也不再是一個 seat 指令。(b) 任何一次 mutation（連 `/seat use` 都算）都會讓舊版 pi-seat 整份拒絕 store，即使使用者根本沒加 API key，還要多一段 migration。(c) 降級體驗最好，代價是兩種寫入格式要維護與測試；以這個套件的使用規模不值得。v1 additive 的代價是降級時錯誤訊息只說 `credential.type must be "oauth"`，而且只在真的有 API-key profile 時發生，REQ-013 已寫明。(d) Pi 自己的 `/login` API-key prompt 也不遮蔽，但 key 在畫面上就可能被錄影或截圖帶走；只開放 CLI 又逼使用者離開 Pi。包住 `Input` 讓 paste、Kitty 鍵盤協定與刪除鍵的行為都沿用 pi-tui，seat 只負責 render 遮蔽後的那一行。(e) 貼錯或撤銷的 key 要等到第一個 turn 才以 401 出現；`GET /v1/models` 不產生 token 用量，代價只是 login 需要網路。
- 前綴判斷：pi-ai 只以 `sk-ant-oat` 認定 OAuth（見 §Pi compatibility），所以 Console 新發的 `sk-ant-usr-…` key 也走 `x-api-key`。validation 拒絕 `sk-ant-oat` 是因為它在 runtime 會被當成 OAuth 送出，拒絕 `sk-ant-admin` 是因為它不能呼叫 Messages API；其餘 `sk-ant-` 形狀交給 live check，不維護白名單。
- Header 優先序：`models.json` 的 provider-level `headers` 在 Pi 的 composer 裡蓋在 request auth 之上（Pi 1.5.0 `provider-composer.js` 的 `withConfiguredAuth`），所以 seat 無法替 API-key request 換掉使用者設定的 `user-agent`。實測（2026-11）：同一把 key、同一個請求，不覆寫 UA 回 200，帶 `user-agent: claude-cli/2.1.280` 回 400 `Your credit balance is too low`——Anthropic 以 UA 把請求歸為 Claude Code，月 credit 不涵蓋，改扣 organization 自購的餘額。所以使用 API-key profile 時 `models.json` 不得覆寫 `anthropic` 的 `user-agent`；OAuth 路徑由 seat 帶自己的 `claude-cli/<version>`（[DEC-017](#dec-017-anthropic-oauth-的-claude-code-版本由-seat-覆寫)），`models.json` 的覆寫一樣會蓋過它，把版本釘死在使用者寫的值。這是 config 層的事，seat 拿不掉。
- Auth 狀態：Pi 的 `isUsingSubscription` 讀的是 `apiKey.check` 回傳的 type。Seat 原本只要擁有 provider 就回 `oauth`，對 API-key profile 會讓 Pi 把 API 計費誤標成 subscription，所以 coordinator 的 `owns` 改為回傳被選中 profile 的 credential type。
- 餘額：Anthropic 沒有回傳 credit 餘額的 API。Usage and Cost API（legacy `/v1/organizations/cost_report` 與 `/v1/organizations/analytics/cost`）只給扣 credit 前的歷史花費，且需要 Admin credential；實測 workspace 範圍的 `sk-ant-usr-` key 回 401 `The Admin API requires an Admin API key or an organization-scoped API key`。所以沒有設定計算週期的 API-key 列只給 Console billing 頁面的連結；以 Admin key 查本週期已花費的做法見 [DEC-016](#dec-016-api-key-spend-以-admin-key-查-cost-analytics-api)。Billing 連結是 OSC 8，跟著 `color` 開關。
- Satisfies: REQ-013, REQ-001, REQ-004, REQ-007。

### DEC-016: API-key spend 以 Admin key 查 Cost Analytics API

- Choice: [REQ-014](./specs/behavior.md#req-014-api-key-spend-per-billing-cycle) 的花費來自 `GET /v1/organizations/analytics/cost`（beta header `analytics-usage-cost-2026-08-24`），以該 profile 自己的 Admin key 驗證。Profile 的 key 以 `GET /v1/organizations/api_keys` 的 `partial_key_hint` 對應到 `api_key_id`，每次查詢重新比對，不快取 id。Schema 仍是 version 1：`SeatApiKeyCredential` 加上可選的 `cycle: { anchor: "YYYY-MM-DD", timeZone: <IANA> }`，同一個物件再加上可選的 `adminKey`，所以 rename、rm 與 login 覆蓋都不需要另外處理它。週期計算放在新的純模組 `src/usage/cycle.ts`（clock-injected、無 I/O），transport 放 `src/usage/spend.ts`，與 `fetch.ts`、`resets.ts` 一樣不依賴 Pi。
- Alternatives: (a) Pi 本地累計每個 response 的 `usage` 再乘價格；(b) Admin key 走環境變數或 1Password；(c) 讓使用者手動提供 `api_key_id`；(d) 快取比對到的 `api_key_id`；(e) 整個 store 共用一把 Admin key，或具名 Admin key 由 profile 引用；(f) 固定起點，不自動進入下一個月。
- Rationale: (a) 只看得到 Pi 自己送出的 request，同一把 key 的其他用途、Pi 外的工具與未記錄的歷史都會漏算，而且要維護價格表。(b) 使用者選擇存進 `seat.json`，與其他 credential 同一套 0600 與 redaction；代價是能管理整個 organization 的 key 與一般 credential 同檔。(c) Console 的 key 頁面才看得到 id，多一個容易貼錯的欄位；hint 比對讓使用者只需設定日期。(d) 省一個 request，但 key 被撤銷重發後快取會靜默指向舊 key；list 呼叫便宜，不值得多一種失效狀態。(e) Admin key 屬於 organization，而使用者的兩把 API key 分屬兩個 organization，共用一把就查不到另一把；具名引用省掉同 organization 的重複設定，但多一層命名、引用與刪除時的關聯檢查，目前每個 organization 只有一把 key，不值得。(f) 使用者選擇每月自動 reset；月底日期 clamp 到當月最後一天，與 Stripe billing anchor 的做法一致。日期最初被解讀為「第一期的起點」，實際使用時使用者輸入的是下一次 reset 日（未來日期），結果畫面只顯示 `cycle starts …`；因此改為日期只取「日」，本期永遠是最近一個已過的 reset 日到下一個，「從某天才開始算」不再支援。`anchor` 仍存完整日期，舊 store 不需遷移。
- API 限制：`starting_at` 必須在 365 天內、單次最多 31 天，月週期剛好一次查完；省略 `ending_at` 即查到現在。`time_bucket_width` 省略時整段只回一列，起點可以是任意帶 offset 的時間，所以台灣午夜不需要對齊 UTC bucket。資料通常 4 小時內更新、最多 24 小時，畫面因此附上 `data_refreshed_at`。
- 實測（2026-11-09，一把 `sk-ant-usr-…` key 與其 organization 的 Admin key）：hint 比對找到唯一 key；不帶 bucket、`starting_at` 為台北午夜（`…T16:00:00Z`）被接受；`anthropic-version: 2023-06-01` 加 beta header 被 Admin API 接受；response 帶 `data_refreshed_at`。DST 跨越使單次範圍超過 31 天的情況尚未實測。
- Satisfies: REQ-014, REQ-001, REQ-013。

### DEC-017: Anthropic OAuth 的 Claude Code 版本由 seat 覆寫

- Choice: [REQ-015](./specs/behavior.md#req-015-claude-code-version-on-anthropic-oauth-requests) 在 `wrapProvider` 實作：anthropic 的 wrapper 把 `oauth.toAuth` 與 `apiKey.resolve` 回傳的每個 `ModelAuth` 交給 `withClaudeCodeIdentity`，key 含 `sk-ant-oat`（pi-ai 自己的 OAuth 判斷）時加上 `headers["user-agent"] = CLAUDE_CLI_USER_AGENT`。Seat profile 與委派給 base 的 Pi 內建 login 都經過這裡，所以 per-turn overlay（存成 api_key override，落在 `apiKey.resolve`）與 subagent child 一併涵蓋。版本只有一個來源：`src/usage/fetch.ts` 的 `CLAUDE_CLI_USER_AGENT`，usage、profile、limit reset 也用它。
- Alternatives: (a) 等 Pi bump 它的常數；(b) `models.json` 設 provider-level `user-agent`；(c) 以 Pi 公開的 `VERSION` 設閘門，Pi 超過已驗證版本就不覆寫；(d) 從 Pi 的 dist 檔 regex 出私有的 `claudeCodeVersion`，seat 的比較新才覆寫。
- Rationale: (a) Pi 的常數落後是常態（0.84.3 是 2.1.75，1.5.x 是 2.1.280），新 model 一上線就壞。(b) 也會套到 API-key request，Anthropic 會把它當 Claude Code 計費（DEC-015），而且是使用者每台機器的手動 config。(c) 完全不會降版，但 Pi 升級後若常數仍舊，新 model 會立刻再壞，要等 pi-seat 調整閘門。(d) 兩個方向都自動，但依賴 Pi 安裝路徑探索與私有常數的 regex，Pi 換打包方式就默默退化。使用者選擇一律覆寫：最簡單，代價是 Pi 的常數超過 seat 之後，到下一次 pi-seat 更新前 UA 會被往下蓋。
- 實測（2026-11-10，Pi 1.5.1）：兩個 seat OAuth profile 以 Pi 的 `claude-cli/2.1.280` 打 `claude-fable-5-2` 都回 400 `claude_code_version_too_old`，同 profile 打 `claude-opus-5` 正常；改帶 `claude-cli/2.1.322 (external, cli)` 後兩者都回應正常，API-key profile 不受影響，usage 端點的 limit-reset 區塊照樣回來。
- Limits: 只在 seat 的 provider 有裝上時生效。缺少 `ProviderHost` slice，或另一個 extension 對 `anthropic` 註冊了 `ProviderConfig` 時（DEC-013 Limits），request 帶的是 Pi 自己的版本。
- Satisfies: REQ-015, REQ-012。

### DEC-018: Antigravity 只透過官方 agy CLI 讀取

- Choice: [REQ-016](./specs/behavior.md#req-016-antigravity-quota-through-the-agy-cli) 的資料來源只有 `agy usage --json`，以使用者自己的環境執行。實作在 `src/usage/agy.ts`：parse、定位、spawn、render 放在一起，比照 `spend.ts` 把一個資料來源的 I/O 與格式化收在同一個模組。Antigravity 是 usage 層的第三個 section，不是 store provider：`UsageSection` 與 `UsageAccount` 改成以 `provider` 區分的 union，`PROVIDER_IDS` 與 store schema 不動。Runner 是 `UsageCollectDeps.agy`。CLI 與 extension 拿到的是 `AgyLocator`（`() => envAgyRunner(process.env)`），在 `cmdUsage` 與 view 每次 load 時才呼叫：其他指令不付定位的 `stat`，Pi session 中途安裝的 agy 也看得到。同一次 load 的 section header 與 walk 共用那一個 runner，兩者不會一個有 agy、一個沒有。其他呼叫端（含既有測試）不帶就沒有這個 section。
- Alternatives: (a) 讀 agy 的 OAuth token，直接打 `cloudcode-pa.googleapis.com/v1internal:*`；(b) 成為完整 provider，每個具名 Google 帳號一個私有 agy HOME（OpenUsage #1767 的做法：`HOME=<dir>`、`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`、登入走 `agy acp --login`）；(c) cache 結果、只在明確要求時重拿；(d) 解析 `response` 的 tab 分隔文字表格。
- Rationale: (a) 把 agy 的 credential 拿到別的工具用違反 Antigravity ToS §6，OpenUsage 在 v0.8.1 就是為此拿掉這條路（PR #1751）。(b) 使用者選擇唯讀：多帳號要新的 login 流程與 schema 變更，工作量約三倍；另有一則未親自驗證的 Google 論壇回覆說包裝 agy 給第三方 app 在 consumer plan 上「not supported」，替多個帳號代管 agy 登入比在本機讀使用者自己的登入更接近那個情境。(c) pi-seat 本來就沒有背景 polling，每次執行都是使用者主動查看，已符合 Google 的 polling 指引（antigravity-cli#2053）；cache 的反對理由同 DEC-011 (d)。(d) 表格是給人看的百分比字串，`command.data` 有 bucket id、`window` 與精確的 `remaining_fraction`。
- Bucket 表、最低版本 1.5.22、兩個 stderr 訊號（`Please sign in to view account usage`、`unexpected argument "usage"`）與 30s timeout 沿用 OpenUsage 的 `AntigravityCLI` / `AntigravityUsageMapper`（MIT，attribution 見 NOTICE）。一處不同：OpenUsage 只在登入時檢查版本，seat 沒有登入流程，所以太舊的 agy 由 `usage` 子指令本身的錯誤訊息辨識。
- 實測（2026-12-09，agy 1.5.25）：已登入時 exit 0、wall time 2.25s、`num_turns: 0`；空的臨時 HOME（`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`）模擬未登入時 exit 1、stdout 空、stderr `Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.`；錯誤 flag 時 exit 2。未使用的 bucket 回報 `remaining_fraction: 1` 與 epoch reset。輸出沒有 email 或方案名稱。
- Process：spawn 時 stdin 是 `ignore`，等待輸入的 agy 因此不會卡住 view；帶 `AGY_CLI_DISABLE_AUTO_UPDATE=true`；agy 跑在自己的 process group（`detached`）。Timeout 或輸出超過 4 MB 時，對整個 group 送 SIGKILL、destroy 本端 pipe，並當場回報，不等 `close`：`close` 要等所有持有 pipe 的程序結束，而沒有 `exec` 的 wrapper 被殺之後，它啟動的程序仍可能一直持有 stdout（review 實測：`sleep 4` 的 wrapper 讓 500ms timeout 拖到 4.2s）。Runner 永不 reject，所以 DEC-011 的收割順序不受影響。Runner 接受 `AbortSignal`，abort 跟 timeout 走同一條清理路徑：view 每次 load 建一個 `AbortController`，下一次 load 與 `dispose` 都 abort 它；CLI 把 SIGINT／SIGTERM／SIGHUP 轉成 abort 再以 128 + signal 編號結束。這是 process group 的代價：agy 不在 seat 的 foreground group 裡，終端機的 Ctrl-C 送不到它。結束碼不用重送 signal 給自己的方式取得，因為 Bun 送達自送 signal 的時間晚於被取消的 walk 以 exit 1 結束（實測）。`collectUsage` 在 Phase 1 之前就啟動 agy，並在 drain 走到 agy slot 時呼叫 `onStoreAccounts`：view 在那時就放開鍵盤，否則 store 帳號早已畫好，游標卻要等最慢的 agy（約 2s，最多 30s）才動得了。定位是幾個 `stat`，不影響 NFR-001 的冷啟預算。
- Env 是 executable 的來源，所以它的來源必須可信。`SEAT_AGY=<絕對路徑>` 讓 smoke 用一個重播 fixture 的假 agy，不碰真機的 Google 帳號。這個變數不像端點 override 那樣限制成 loopback，前提是只有能啟動 seat 的人能設定它。這個前提原本不成立：Bun 預設載入 cwd 的 `.env`，review 實測在一個目錄放 `.env`（`SEAT_AGY=./evil.sh`）後在那裡執行 `seat`，`evil.sh` 就被執行了。因此 CLI 的 shebang 加上 `--no-env-file`（同時讓 repo 的 `.env` 無法改 `PI_SEAT`、`PI_CODING_AGENT_DIR`），`SEAT_AGY` 與 `PATH` 只接受絕對路徑。同一個 cwd 的 `bunfig.toml` 更直接：它的 `preload` 能在 seat 裡執行程式碼，`--no-env-file` 擋不住（review 實測）。這個缺口在 bun shebang 一開始就存在，所以 shebang 也加上 `--config=/dev/null`，讓 Bun 讀一份空設定，完全不看 cwd 的 bunfig；實測連格式錯誤的 bunfig 也不影響。seat 的 CLI 沒有任何 runtime 設定依賴 bunfig，repo 自己的 `bunfig.toml` 只有 `[test]` preload。Extension 跑在 Pi 的 node runtime 上，Pi 1.8.0 的 dist 沒有任何 dotenv 載入，不受影響。README 的 from-source shim 也明寫這兩個 flag，因為 shim 直接呼叫 bun，不經過 shebang。`env -S` 需要 macOS 或 GNU coreutils 8.30 以上。
- Satisfies: REQ-016, REQ-006, REQ-010。

## Related

- [specs/behavior.md §Store](./specs/behavior.md#store) ← store、refresh、login 的行為契約（DEC-001/003/005 的 Satisfies 對象）
- [specs/behavior.md §Selection & runtime](./specs/behavior.md#selection--runtime) ← pin、default、fail-closed overlay、Codex invalidation 的行為契約（DEC-002 與 per-turn lifecycle）
- [specs/behavior.md §Usage](./specs/behavior.md#usage) ← usage CLI 與 in-session view 的行為契約（DEC-004/007/008/009/010/011/012/014/018）
- [RELEASING.md §Facts](./RELEASING.md#facts) ← DEC-006 部署形態對應的發佈 facts 與程序
