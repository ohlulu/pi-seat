# pi-seat

[English](./README.md) | **繁體中文** | [日本語](./README.ja.md) | [Español](./README.es.md) | [Français](./README.fr.md)

[Pi](https://github.com/badlogic/pi-mono) 的多帳號管理工具——每個 session 可獨立切換 Anthropic 與 OpenAI Codex 的 OAuth 帳號，並在終端機直接看用量。

- **命名 profile** — `work`、`personal`、`team`…每個 profile 持有獨立的 OAuth grant，存放在獨佔 store，永不寫入 Pi 的 `auth.json`。Anthropic profile 也可以改存 Console API key，在方案用量與 API 計費之間切換只要一個指令。
- **Session pin** — 透過 `PI_SEAT` 環境變數，同時開兩個 Pi session 各用不同帳號。
- **用量圖表** — 每個 profile 的 5 小時與每週用量 bar，CLI 直接呈現。顏色看的是消耗速度而不是用量高低：照目前速度會在重置前超支就是紅色，接近超支是黃色，還有餘裕是綠色。裝了官方 Antigravity CLI 的話，Gemini 額度也一起顯示。
- **Fail-closed** — credential 無法 refresh 並驗證時，跑在該 provider 上的 turn 直接中止，絕不讓請求騎在過期或錯誤的帳號上；壞掉的 profile 也擋不住跑在其他 provider 上的 turn。

## 需求

- [bun](https://bun.sh)
- [Pi](https://github.com/badlogic/pi-mono)，並已用 Anthropic 或 OpenAI Codex OAuth 登入
- 選配：[Antigravity CLI](https://github.com/google-antigravity/antigravity-cli)（`agy` 1.5.22 以上），用於 Antigravity 額度區塊
- Linux 上使用選配 CLI 需要 GNU coreutils 8.30 以上的 `env`（shebang 用到 `env -S`）；macOS 不需額外處理

## 安裝

```sh
pi install npm:pi-seat    # extension — 在 Pi 裡加入 /seat
```

這就是完整安裝。`/seat` 涵蓋所有指令：`login`、`use`、`rm`、`rename`、`status`、`whoami`、`usage`。

<details>
<summary>選配：seat CLI</summary>

Extension 完全不依賴 CLI，所以只有需要 `/seat` 結構上做不到的事情時才裝——`--plain` / `--json` 輸出（給 shell prompt segment 用），以及不開 Pi session 就看額度。

`pi install` 已經在 `~/.pi/agent/npm/node_modules/.bin/seat` 放了一個可用的執行檔，只是那個目錄不在 `PATH` 上。把它 link 到 `PATH` 上的目錄即可：

```sh
ln -sf ~/.pi/agent/npm/node_modules/.bin/seat /usr/local/bin/seat
```

`bun add -g pi-seat` 也可以，但它會把同一個套件再下載一份，之後你有兩份安裝要各自更新。

</details>

<details>
<summary>或從原始碼安裝</summary>

```sh
git clone https://github.com/ohlulu/pi-seat.git && cd pi-seat && bun install
```

把 repo 路徑加進 `~/.pi/agent/settings.json` 的 `packages`。選配的 CLI 則在 `PATH` 上建立 `seat` shim：

```sh
printf '#!/bin/sh\nexec bun --no-env-file --config=/dev/null /path/to/pi-seat/src/cli/main.ts "$@"\n' > /usr/local/bin/seat
chmod +x /usr/local/bin/seat
```

</details>

## 快速上手

在 Pi session 內：

```
/seat login work        # 走 OAuth 建立新 grant，存為 "work"
/seat use work          # 把 "work" 設為全域預設
/seat use work -a w     # 順便把別名 "w" 指到它
/seat status            # 用量、預設與 pin — ↑↓ 選取、enter 切換、x 用 reset、esc/q 關閉
```

`/seat` 與 `/seat status` 在 TUI session 會開互動式用量畫面；非 TUI（RPC、`pi -p`）則退回純文字輸出。畫面中用 `↑↓`/`jk` 在帳號間移動，`enter` 把游標所在的帳號設為該 provider 的 default；選到 built-in 那列則是把該 provider 交還給 Pi 內建登入。`x` 會對游標所在的帳號使用一張 reset 券（Codex 的 reset credit 或 Claude 的 limit reset），先跳出 `y`/`n` 確認，列出是哪一張、期限，以及 server 可能拒絕的原因；用量條下方的 `credits` 那列顯示還剩幾張。畫面以有框的浮動視窗蓋在對話上方；比終端機高時，方向鍵也會捲動內容（PgUp/PgDn 也可以，Pi 的 fullscreen 模式下滑鼠滾輪也行），按鍵說明固定在底部。

把某個 session 固定在特定帳號（優先於預設，只影響該 session）：

```sh
PI_SEAT=work pi         # 裸 label 指 anthropic
PI_SEAT="anthropic:work,openai-codex:team" pi
```

從 shell 查用量：

```sh
seat                    # 所有 profile 的用量 bar
seat status --plain     # TSV 輸出，供 shell prompt 使用
```

`use default` 清除預設、還原 Pi 內建登入。`rm`、`rename` 與可重複的 `-a <alias>`（`login` 和 `use` 都支援）語意如你所料。

### Anthropic API key

Anthropic profile 可以存 Claude Console 的 API key，取代 OAuth grant。用它發出的請求會計入該 key 所屬的 Console organization，不佔方案用量；Max、Ultra、Team 方案每月附贈的 API credit 就是花在這裡（[說明](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans)）。

```
/seat login console --api-key -a c    # masked 輸入；存入前先向 Anthropic 驗證 key
/seat use c                           # 切到 API 計費；/seat use work 切回來
```

```sh
seat login console --api-key          # CLI：從 stdin 讀 key 並關閉 echo，永不經過 argv
PI_SEAT=console pi                    # 把單一 session pin 在這把 key 上
```

`-k` 是 `--api-key` 的縮寫。key 絕對不要寫在指令上：寫上去的當下它就已經進了 shell 或 Pi 的輸入歷史，所以 seat 會拒絕任何長得像 key 的參數。請撤銷那把 key，再到提示出現時貼上新的。要用 pipe 換掉既有 profile 的 key，請先 `seat rm`，因為覆蓋確認需要終端機。

以下情況會拒絕存入：key 是 Claude OAuth token（`sk-ant-oat…`）或 Admin key，或 Anthropic 的驗證沒有回成功。API-key profile 沒有方案用量 meter：usage view 與 `seat` 只列出它，並附一條可點擊的 Console billing 頁面連結，餘額要到那裡看（Anthropic 沒有查餘額的 API），`x` 也沒有 reset 可用。Pi 會把這個 session 標成 API 計費，而不是 subscription。只有 `anthropic` 接受 API key。

不要在 `~/.pi/agent/models.json` 覆寫 `anthropic` 的 `user-agent` header：API-key 請求也會帶上它，seat 拿不掉。值是 `claude-cli/…` 時，Anthropic 會把請求當成 Claude Code 計費，月 credit 不涵蓋，organization 沒有自購餘額就會回 `Your credit balance is too low`。OAuth 請求由 seat 自帶較新的 `claude-cli/…` user-agent，覆寫只會把版本釘死在你寫的值。

含 API-key profile 的 store 無法被 pi-seat 0.5.0 以前的版本讀取，降版前請先移除該 profile。

### API key 已花費

Anthropic 沒有查詢剩餘餘額的 API，但 Admin API 會回報一把 key 花了多少。替 API-key profile 設定每月週期，再加上它所屬 Console organization 的 Admin key，usage view 和 `seat` 就會顯示本週期開始以來的花費，取代 billing 連結。

```sh
seat since console 11/27/2026         # 或 2026-11-27；每月 27 日開始新週期
seat admin-key console                # 從 stdin 讀 Admin key 並關閉 echo，存入前先驗證
```

```
● console · API key
  spent $23.47 since 2026-11-27
  resets 2026-12-27 · data as of 14:05
```

日期只用來指定每月幾號 reset，過去或未來的日期都一樣：11/9 輸入 `11/27/2026`，算的是 10/27 到 11/27。每期從執行 `since` 那台機器所在時區的 00:00 開始；當月沒有那一天時，在當月最後一天 reset。Admin key 屬於單一 Console organization，所以每個 API-key profile 各自綁一把：分屬兩個 organization 的 API key 需要兩把 Admin key。到 Console 的 Settings → Admin keys 建立；Admin API 只開放給 organization 帳號，個人帳號不能用。它和其他 credential 一起存在 `seat.json`，永不印出，只用來列出 organization 的 key 和讀取花費，`seat admin-key console --rm` 即可刪除。Anthropic 的花費資料最多延遲 24 小時（通常 4 小時內），所以畫面會顯示資料時間。在 Pi 裡用 `/seat since` 與 `/seat admin-key` 效果相同。

設定過週期或 Admin key 的 store，pi-seat 0.6.0 以前的版本無法讀取：降版前請對每個 profile 執行 `seat since <label> --clear` 與 `seat admin-key <label> --rm`。

### Antigravity 額度

裝了官方 [Antigravity CLI](https://github.com/google-antigravity/antigravity-cli)（`agy` 1.5.22 以上）時，用量畫面與 `seat` 最後會多一個 `ANTIGRAVITY` 區塊，顯示 `agy` 目前登入的那個 Google 帳號：Gemini 5 小時與每週額度、方案有回報時的 Argon 每週額度，以及 Antigravity 裡 Claude/GPT 的額度。還沒用過的窗顯示 0%，不顯示重置時間。

Seat 只透過執行 `agy usage --json` 讀取（不消耗任何 model turn），時機是開啟用量畫面、按 `r`、或執行 `seat`。它不讀 agy 的 token，也不自己呼叫 Google 的 endpoint。這個區塊是唯讀的：要換 Google 帳號請在 agy 裡切換，`/seat use` 管不到它。agy 未登入時顯示 `run agy to sign in`，exit code 維持 0；agy 版本太舊、超過 30 秒沒回應、或輸出無法解析時，`seat` 以 exit 1 結束。`seat usage --json` 會在 `antigravity` 底下附上 agy 自己的 `command.data`。`SEAT_AGY=off` 可隱藏這個區塊，`SEAT_AGY=/path/to/agy` 可指定要用的執行檔。

## 安全設計

Profile 存於 `~/.pi/agent/seat.json`（0600、file lock、atomic write）。API key 也存在這裡，永不印出。每個 OAuth profile 獨佔一份 grant——credential 永不與 Pi 的 `auth.json` 互相複製，因為 Anthropic refresh token 是 single-use，共享 grant 必然導致 double-spend。跨 process 的 token refresh 為 single-flight。

## License

MIT。credential lifecycle 層改作自 [pi-accounts](https://www.npmjs.com/package/@narumitw/pi-accounts)（MIT）——見 [NOTICE](./NOTICE)。
