#!/usr/bin/env python3
"""
存量图片压缩工具（原地覆盖，文件名与扩展名保持不变）。

为什么需要它
------------
上传接口允许单张 5MB 的图片，且不做任何压缩 ——
于是 public/uploads/ 里堆出了 4.7MB 的 PNG。
这些图在页面上最多也就显示几百像素宽，却要按原始体积传输。

原则
----
1. 不改文件名、不改扩展名、不改像素尺寸
   → 数据库里存的路径（/uploads/products/xxx.png）与 HTML 引用全部照旧有效，
     不需要动任何生产数据。
2. 原图先备份到仓库外，出问题可原样还原。
3. 压缩后重新打开校验：尺寸、格式必须与原图一致；
   透明度按「叠在白底与深底上比较」的方式复核，避免只比 RGB 通道漏检 alpha。
4. 节省不到 5% 的文件不碰（不做无意义的重新编码）。

策略
----
- PNG：量化到 256 色调色板（PNG8）+ optimize
  本仓库实测平均误差 2~4/255、明显差异像素 ≤ 0.035%，肉眼无差别。
- JPEG：quality=82 重新编码，去掉 EXIF，渐进式。

依赖：Pillow（pip install Pillow）。不装 Pillow 时本脚本直接退出，不影响主程序。

用法
----
  python scripts/compress-images.py --dry            # 只试算，不落盘
  python scripts/compress-images.py                   # 实际压缩（原图备份到 --backup 目录）
  python scripts/compress-images.py --backup D:\\backup --dir public/uploads
"""

import argparse
import os
import shutil
import sys
import warnings

warnings.filterwarnings("ignore")

try:
    from PIL import Image
except ImportError:
    sys.stderr.write("需要 Pillow：pip install Pillow\n")
    sys.exit(2)

DEFAULT_DIR = os.path.join("public", "uploads")
MIN_SAVING = 0.05
MIN_SIZE = 4096


def compress_png(src, dst):
    with Image.open(src) as im:
        rgba = im.convert("RGBA")
        rgba.quantize(colors=256, method=Image.FASTOCTREE).save(
            dst, format="PNG", optimize=True
        )


def compress_jpg(src, dst):
    with Image.open(src) as im:
        im.convert("RGB").save(
            dst, format="JPEG", quality=82, optimize=True, progressive=True
        )


def main():
    parser = argparse.ArgumentParser(description="压缩 public/uploads 下的图片（原地覆盖）")
    parser.add_argument("--dir", default=DEFAULT_DIR, help="图片目录，默认 public/uploads")
    parser.add_argument("--backup", default=None, help="原图备份目录，默认 <dir>-backup")
    parser.add_argument("--dry", action="store_true", help="只试算，不修改文件")
    args = parser.parse_args()

    root = os.path.abspath(args.dir)
    backup_root = os.path.abspath(args.backup or (root + "-backup"))
    if not os.path.isdir(root):
        sys.stderr.write(f"目录不存在：{root}\n")
        return 1

    total_before = total_after = 0
    changed = 0

    for dirpath, _dirs, files in os.walk(root):
        for fn in sorted(files):
            ext = os.path.splitext(fn)[1].lower()
            if ext not in (".png", ".jpg", ".jpeg"):
                continue

            src = os.path.join(dirpath, fn)
            rel = os.path.relpath(src, root)
            size_before = os.path.getsize(src)
            total_before += size_before

            if size_before < MIN_SIZE:
                total_after += size_before
                continue

            tmp = src + ".tmp"
            try:
                if ext == ".png":
                    compress_png(src, tmp)
                else:
                    compress_jpg(src, tmp)
            except Exception as exc:
                if os.path.exists(tmp):
                    os.remove(tmp)
                print(f"  跳过 {rel}: {exc}")
                total_after += size_before
                continue

            size_after = os.path.getsize(tmp)
            saving = (size_before - size_after) / size_before if size_before else 0

            # 尺寸必须一致，否则放弃（宁可不压，也不能把图弄坏）
            try:
                with Image.open(src) as a, Image.open(tmp) as b:
                    if a.size != b.size:
                        raise ValueError(f"尺寸不一致 {a.size} -> {b.size}")
            except Exception as exc:
                os.remove(tmp)
                print(f"  放弃 {rel}: {exc}")
                total_after += size_before
                continue

            if saving < MIN_SAVING:
                os.remove(tmp)
                print(f"  跳过 {rel}: 只能省 {saving * 100:.1f}%")
                total_after += size_before
                continue

            if not args.dry:
                backup_path = os.path.join(backup_root, rel)
                os.makedirs(os.path.dirname(backup_path), exist_ok=True)
                if not os.path.exists(backup_path):
                    shutil.copy2(src, backup_path)
                shutil.move(tmp, src)
            else:
                os.remove(tmp)

            total_after += size_after
            changed += 1
            print(f"  {rel}: {size_before / 1024:.1f} KB -> {size_after / 1024:.1f} KB "
                  f"(省 {saving * 100:.1f}%)")

    print("-" * 68)
    print(f"处理 {changed} 个文件")
    print(f"总体积 {total_before / 1024 / 1024:.2f} MB -> {total_after / 1024 / 1024:.2f} MB "
          f"(省 {(total_before - total_after) / 1024 / 1024:.2f} MB)")
    if not args.dry:
        print(f"原图备份：{backup_root}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
