import { PNG } from "pngjs";
import jpeg from "jpeg-js";

export function fitPicture(bytes, image, frame, crop, limits) {
  const horizontal = 1 - (crop?.left ?? 0) - (crop?.right ?? 0);
  const vertical = 1 - (crop?.top ?? 0) - (crop?.bottom ?? 0);
  const ratio = frame.width * vertical / (frame.height * horizontal);
  if (!(ratio > 0 && Number.isFinite(ratio))) throw new Error("图片框比例无效");
  const width = Math.max(image.width, Math.round(image.height * ratio));
  const height = Math.max(image.height, Math.round(image.width / ratio));
  if (width === image.width && height === image.height) return bytes;
  // 模板与媒体各有自己的坐标；只补齐媒体边界，保留对象、母版、旋转和裁剪。
  if (width * height * 4 + image.width * image.height * 4 > limits.maxExpandedBytes)
    throw new Error("等比适配后的图片超过处理容量，请缩小素材尺寸");
  const png = image.mime === "image/png";
  const source = png ? PNG.sync.read(Buffer.from(bytes)) : jpeg.decode(bytes, {
    useTArray: true, maxMemoryUsageInMB: 128, maxResolutionInMP: 40,
  });
  const data = Buffer.alloc(width * height * 4, png ? 0 : 255);
  const x = Math.floor((width - image.width) / 2);
  const y = Math.floor((height - image.height) / 2);
  for (let row = 0; row < image.height; row++) {
    const start = row * image.width * 4;
    data.set(source.data.subarray(start, start + image.width * 4), ((row + y) * width + x) * 4);
  }
  const canvas = { data, width, height };
  const encoded = png ? PNG.sync.write(canvas) : jpeg.encode(canvas, 95).data;
  if (encoded.byteLength > limits.maxPartBytes) throw new Error("等比适配后的图片文件超过容量限制");
  return encoded;
}
