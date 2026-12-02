# 发布

扩展市场**从 npm 安装**，GitHub 是源码与索引入口。所以「在 GitHub 上发布」这件事分两步：
GitHub Actions 把包推到 npm，然后（可选）在索引仓提一个 `[sync]` issue 让它马上进市场。

索引仓是 [Pal-AI-Lab/cortico-extensions](https://github.com/Pal-AI-Lab/cortico-extensions)，
市场列表以 npm 搜索结果（`keywords:cortico-world`）为底，用索引仓的 `catalog.json` 补标签、徽标、
图标、截图、下载量与评分。只发 npm、不提 issue 也能出现在市场里，只是没有官方标签与讨论帖。

## 1. 发版前

```powershell
npm run verify        # check-api → typecheck → test → describe，必须全绿
npm run build         # 只在改过 src/webui/client.ts 时：dist/webui.js 是页面真正的产物
```

`verify` 依赖 `vendor/cortico` 与 `node_modules` 两个 junction，它们不在仓库里，所以 CI 跑不了测试；
**本地全绿之后再打 tag**。

检查这几项与市场有关的东西：

- `package.json` 的 `version`、`cortico.displayName` / `icon` / `describe` / `webUiClient`、`os`；
- `describe.json` 与代码一致（`npm run describe` 会重写它）；
- `CHANGELOG.md` 里有当前版本的二级标题（市场按它显示这一版的更新说明）；
- `hideAugmentWinRates` 的默认值：对外分发时保持 `true`，见 `docs/合规边界.md`。

## 2. 推到 npm（GitHub Actions）

`publish.yml` 在推 `v*` tag 时跑，也可以手动 `workflow_dispatch`：

```powershell
git tag v0.1.0
git push origin v0.1.0
```

前提是仓库的 Actions secret 里有 `NPM_TOKEN`：npm 账号 → Access Tokens → 生成 Automation token，
填到 GitHub 仓库的 Settings → Secrets and variables → Actions。工作流会先比对 tag 与 `package.json`
的版本、检查市场要用的字段与文件都在，再 `npm publish --access public`。

没有 token 时也可以在本机 `npm login` 之后手动发：

```powershell
npm publish --access public
```

`package.json` 的 `publishConfig.registry` 固定写的是 `registry.npmjs.org`：本机 `.npmrc` 用的是镜像源，
不写这一条会把包发到镜像之外的地址上。

## 3. 进索引仓（可选，但建议）

npm 已经有包之后，在索引仓提一个同步申请，Action 会马上扫一遍，开讨论帖并写 `catalog.json`：

```powershell
gh issue create --repo Pal-AI-Lab/cortico-extensions `
  --title "[sync] cortico-world-coach" `
  --body "package: cortico-world-coach"
```

标签（`cortico.tags`）已经在 `package.json` 里声明，市场只认词表内的：`game`、`external-setup`、
`experimental`、`high-cost`、`unofficial-api`。官方标注（`coopanion` 这类蓝色标签）只能由官方加，
自己写不算。

## 4. 之后

- 改版本号 → 改 `CHANGELOG.md` → `npm run verify` → 打 tag → 推。
- 市场每 30 分钟扫一次 npm，新版本一般半小时内出现；急的话再提一个 `[sync]` issue。
- 装过的用户看到「待重启」是正常的：扩展的 WebUI 产物在加载时读进内存，重启进程才换成新版本。
