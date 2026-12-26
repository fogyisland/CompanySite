# 站点内容管理器（桌面端）

在本地撰写与管理网站内容，登录后一键推送到网站。
**不想什么都上网站点的时候，就用这个。**

- 技术栈：.NET 8 + WPF（Windows 桌面）
- 本地稿库：SQLite（`%APPDATA%\SiteManager\sitemanager.db`）
- 与网站通信：复用后台的同一套 API 与会话（`connect.sid` Cookie）

---

## 一、构建与运行

```powershell
# 构建
dotnet build desktop\SiteManager\SiteManager.csproj -c Release

# 运行
desktop\SiteManager\bin\Release\net8.0-windows\SiteManager.exe

# 打成免安装的单文件（目标机器不需要装 .NET）
dotnet publish desktop\SiteManager\SiteManager.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o desktop\dist
```

首次运行需要联网还原 NuGet 包（`CommunityToolkit.Mvvm`、`Microsoft.Data.Sqlite`）。

## 二、怎么用

1. **登录**：填站点地址（默认 `https://www.booming.one`）、后台账号（邮箱）与密码。
   会话与浏览器里的后台一致，登录一次即可调用所有管理员接口。
2. **左边选内容类型**：分类 / 标签 / 产品 / 动态（文章）/ 产品文档 / FAQ / 横条。
3. **先拉取**：点「拉取」把网站上的内容拉到本地。此后完全离线可用。
4. **本地改**：点「新建」或「编辑」，改完点「保存到本地」。
5. **推送**：点「推送」把本地改动上传到网站；也可以「保存并推送」一步到位。

列表右侧的「同步」列会显示每条的状态：

| 状态 | 含义 |
|---|---|
| 已同步 | 本地与网站一致 |
| 本地新建 | 刚在本地建的，还没推 |
| 待推送 | 本地改过，还没推 |
| 冲突 | **两边都改过** —— 推送会跳过，需要人工裁决 |
| 待删除 | 本地标记删除，推送后才会真的删 |

## 三、冲突怎么办

「拉取」时若发现本地改过、而网站上的更新时间也变了，这条会被标成**冲突**，
**两边的内容都不会被自动覆盖**。处理办法：

- 想用网站上的版本：先在本地把它删掉或改回来，再「拉取」一次（服务器版本会覆盖本地）；
- 想保留本地版本：直接「推送」—— 但冲突项会被跳过，先把它改成别的状态
  （例如重新拉取后本地未改动的项会变成「已同步」，冲突标记随之解除）再推。

## 四、命令���（自检用）

```powershell
# 界面截图（渲染窗口内容，不受桌面遮挡影响）
SiteManager.exe --shot D:\tmp\app.png

# 同步自检：登录后逐类拉取并打印结果，用来验证接口契约与字段映射
SiteManager.exe --sync-test http://127.0.0.1:15000 you@example.com password
```

## 五、目录结构

```
desktop/SiteManager/
├── Models/
│   ├── EntitySchema.cs     字段定义与实体定义（表驱动的基础）
│   └── EntityCatalog.cs    全部实体的定义：字段、接口、发布动作
├── Data/
│   └── LocalStore.cs       SQLite 本地稿库
├── Services/
│   ├── SiteApiClient.cs    HTTP + 登录 + 错误处理
│   ├── SyncService.cs      拉取 / 推送 / 冲突判定
│   └── ScreenshotHelper.cs 界面自检用的截图
├── ViewModels/             MVVM（CommunityToolkit.Mvvm）
├── Views/                  窗口与用户控件
├── Converters/             值转换器与模板选择器
└── Themes/Common.xaml      共享样式（配色、按钮、输入框、列表）
```

## 六、怎么加一类新内容

只改 `Models/EntityCatalog.cs`，加一条 `EntityDef`：

```csharp
new EntityDef
{
    Type = "faq",
    DisplayName = "FAQ",
    Icon = "❓",
    ListEndpoint = "/api/faqs",
    CreateEndpoint = "/api/faqs",
    UpdateEndpoint = "/api/faqs/{id}",
    DeleteEndpoint = "/api/faqs/{id}",
    TitleField = "question",
    Fields = { new FieldDef { Key = "question", Label = "问题", Required = true, ShowInList = true } }
}
```

列表、编辑器、拉取、推送全部自动生效，不必再写界面代码。

字段类型：`Text` / `Multiline` / `Html` / `Number` / `CheckBox` / `Select` /
`MultiSelect`（标签，逗号分隔的 slug）/ `StringList`（一行一条）/ `ObjectList`（结构化，每行一条、列用 `|` 分隔）。

## 七、注意事项

- **桌面端不进部署包**：`scripts/sync-up.js` 会跳过 `desktop/`，服务器上不会多出这些文件。
- **编译产物不入库**：`desktop/**/bin`、`desktop/**/obj` 已在 `.gitignore` 中。
- **服务器上必须先有对应的接口**：分类、标签、横条依赖后台新增的
  `/api/admin/categories`、`/api/admin/tags`、`/api/admin/banners`；
  这些接口没上线时，桌面端会显示「拉取失败（HTTP 404）」，其余类型不受影响。
- **内容以本地为准**：桌面端不会自动推送，务必确认后再点「推送」。
