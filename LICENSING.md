# 许可与第三方声明

许可证是**严格口径**：本项目按 `AGPL-3.0-or-later` 授权，不放松、不改宽松协议。全文见 [`LICENSE`](./LICENSE)。

## 1. 本项目自身

| 项 | 内容 |
|---|---|
| 许可 | GNU Affero General Public License v3.0 **或更新版本**（`AGPL-3.0-or-later`） |
| 权利人 | Pal AI Lab |
| 适用对象 | 本仓库 `cortico-world-coach/` 下的全部原创代码与文档（`src/`、`tests/`、`scripts/`、`dist/` 与各 `.md`） |
| 依据 | `package.json` 的 `license` 字段 + 本文件 + [`LICENSE`](./LICENSE) 全文 |

因为选的是 **or-later**，收到本软件的人可以按 AGPL v3 使用，也可以按自由软件基金会后续发布的任一更新版本使用。

### AGPL 第 13 条要注意的地方

本插件是一个会被宿主加载、并通过 WebUI 与用户交互的扩展。如果**修改后**的版本被用来向他人提供服务（包括作为预装环境分发、或做成在线服务），第 13 条要求向使用者提供对应源码。具体做法：

- 分发二进制或预装环境时，一并提供本仓库的源码归档（或给出可长期访问的源码获取地址）；
- WebUI 页面上给出源码获取入口，或在随附说明里写明。

现状：本插件按 `M6.5` 的决定**保持独立仓库、不并入 Coopanion**，靠宿主 `extensions/` 的 `link:` 加载，没有对外分发行为。这条约束在将来分发时才生效。

## 2. 随仓库一起带进来的第三方代码

| 组件 | 位置 | 许可 | 说明 |
|---|---|---|---|
| `cortico` 框架 | `vendor/cortico` | **MIT**，Copyright (c) 2026 Phantivia | 只是一个指向宿主 checkout 的符号链接，**不是本项目的代码**。MIT 与 AGPL 兼容：本项目可以依赖它，但 `vendor/cortico` 里的文件仍按 MIT 授权，不得被本项目的 AGPL 覆盖或改写许可证头 |

`vendor/` 已排除在 `tsconfig.json` 的 `include` 之外，打包时也不会进 `files`。分发本项目时如果不带 `vendor/`，接收方需要自己提供框架。

## 3. 运行时取用的外部数据

这些数据不随仓库分发，只在运行时按需请求，各自许可见下表。工具的每一条输出末尾都会带「来源 + 取数时间 + 许可」（`format.ts` 的 `sourceLine()`），这是许可要求的署名落地方式。

| 来源 | 用途 | 许可 / 限制 |
|---|---|---|
| `game.gtimg.cn` `kiwi_augments.json` | 强化中文名、稀有度、效果文本、数值 id | 官方资源文件，随客户端分发；本项目只读引用 |
| `mlol.qt.qq.com` `fuwen_aram_rune_rank_v2` | 强化全局胜率 / 名次 / 选取率 | 非官方端点，按日快照；**不保证稳定性**，属事实性数据引用，不主张任何权利 |
| `raw.githubusercontent.com/czgreat/aramhex-data` | 英雄维度大乱斗胜率 / 名次 / 选取率 / 样本量，以及英雄 × 强化矩阵 | **CC BY-NC 4.0**——必须署名、**禁止商业使用**。输出的来源行固定带仓库地址与许可标记；本项目自身也不得商业化使用这批数据 |
| `api-hc.metatft.com` | 云顶阵容强度（均名次 / 前四率 / 吃鸡率） | 第三方公开接口，按 `Origin`/`Referer` 正常调用，不做批量抓取 |
| `raw.communitydragon.org` `cdragon/tft/zh_cn.json` | 云顶弈子、羁绊、费用的中文静态表 | Riot 的 Community Dragon 项目，遵循 Riot 的开发者条款（Legal Jibber Jabber） |

**CC BY-NC 4.0 是这里最硬的一条**：它比 AGPL 更严格地限制了使用场景。两者叠加后的实际效果是——本插件既不能闭源分发（AGPL），也不能商业化使用（CC BY-NC）。`合规边界.md` 里的「国服、本地、非商用」口径与这一条一致，不是保守估计。

## 4. 与宿主的关系

`M6.5` 结论：本插件是**宿主的一个可选扩展**，不是宿主自带的一部分。

- 加载方式：宿主 `data/extensions` 用 `link:` + 符号链接指向本仓库源码，不复制、不内嵌。
- 许可证互不影响：宿主与框架是 MIT，本项目是 AGPL，两者只通过包边界（`cortico/*` 说明符）交互，不产生派生关系。
- 框架升级靠 `framework-pin.json` + `npm run check-api` 主动比对，见 `集成方案.md` 与 AGENTS.md。

## 5. 如果你要再分发

三条都要满足：

1. 附上 [`LICENSE`](./LICENSE) 全文，并保留本文件；
2. 按 AGPL 第 13 条提供对应源码（见上文）；
3. 保留 `aramhex-data` 的署名与其 CC BY-NC 4.0 标记，且**不得用于商业目的**——这一条不会因为你的分发方式而改变。
