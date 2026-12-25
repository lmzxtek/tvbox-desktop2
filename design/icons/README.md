# TVBox 图标设计说明

## 一、设计理念

**概念**：圆角方盒（代表 **Box**）+ 内嵌播放三角（代表 **TV / 播放**），组合成产品名「TVBox」的视觉双关。

- **方盒**：圆角方形色块象征「盒子/容器」，呼应产品把分散影视源收拢为统一播放器的核心价值
- **三角**：播放键是视频应用最强的识别符号，一眼传达「这是看片的」

**风格**：扁平极简、无渐变、无阴影、无描边。纯色块 + 高对比图形，符合当代极简审美。

## 二、色彩参数

| 用途 | 色值 | 对应 tokens.css |
|---|---|---|
| 主底色 | `#2563eb` | `--accent` |
| 图形（播放三角） | `#ffffff` | `--bg` |
| 暗色版底色 | `#1d4ed8` | `--accent-hover` |
| 暗色版图形 | `#eff4ff` | `--accent-soft` |

色彩完全沿用项目现有主辅色体系，保证品牌一致性。

## 三、文件清单

| 文件 | 用途 | 尺寸 |
|---|---|---|
| `tvbox-icon.svg` | 主版本（应用商店/桌面图标/Web 导航） | 512×512 矢量 |
| `tvbox-icon-dark.svg` | 暗色/头像版（社交媒体头像） | 512×512 矢量 |
| `favicon.svg` | 小尺寸优化版（favicon） | 64×64 矢量 |

## 四、各尺寸适配规范

| 场景 | 推荐尺寸 | 使用版本 |
|---|---|---|
| 应用商店展示 | 1024×1024 | `tvbox-icon.svg` 导出 |
| 桌面图标（Win/macOS） | 256×256 | `tvbox-icon.svg` 导出 |
| favicon | 16 / 32 / 64 | `favicon.svg` 导出 |
| Web 导航标识 | 48 / 64 | `tvbox-icon.svg` 导出 |
| 社交媒体头像 | 512×512 | `tvbox-icon-dark.svg` |

## 五、小尺寸可用性策略（16-48px）

favicon 版采用「实心粗三角 + 圆角方盒」设计：
- 去掉任何内部细节（无描边、无分割线）
- 三角斜边更粗壮，缩到 16px 仍可识别为播放键
- 圆角半径随尺寸等比缩小，避免小尺寸粘连

## 六、PNG 导出方法

SVG 为矢量源，用任意工具导出 PNG：

```powershell
# 用 ImageMagick（需安装）
magick -background none tvbox-icon.svg -resize 256x256 tvbox-icon-256.png

# favicon 多尺寸
magick -background none favicon.svg -resize 16x16 favicon-16.png
magick -background none favicon.svg -resize 32x32 favicon-32.png
magick -background none favicon.svg -resize 64x64 favicon-64.png
```

## 七、使用规范

1. **最小留白**：图标四周至少留 8% 内边距（已是设计内建）
2. **禁止变形**：始终保持 1:1 比例，禁止拉伸
3. **背景**：浅色背景用主版本，深色背景用暗色版本
4. **禁止改色**：仅用指定四色，不要自行衍生新色
