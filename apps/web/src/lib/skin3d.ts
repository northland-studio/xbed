/**
 * 用 skinview3d（three.js）把 64×64 Minecraft 皮肤渲染成 3D 全身图。
 *
 * 与玄剑官网 GMIRS 档案导出的皮肤图保持一致（同一套库、同一视角、同一 zoom），
 * 避免手写 2D 拼图那种「抽象」效果。skinview3d 体积较大，这里全部动态 import，
 * 不会进入首屏 chunk。
 */

export interface RenderSkinOptions {
  width?: number;
  height?: number;
  /** 相机缩放，默认 1.05（与官网导出一致） */
  zoom?: number;
  /** 设备像素比，默认 2，海报里放大也不糊 */
  pixelRatio?: number;
}

/**
 * 渲染皮肤为 HTMLImageElement（可直接 drawImage 到海报画布）。
 * skinUrl 为空时渲染 skinview3d 自带默认皮肤（Steve）。
 * 渲染失败返回 null，调用方可回退到 2D 绘制。
 */
export async function renderSkinToImage(
  skinUrl: string | null | undefined,
  options: RenderSkinOptions = {},
): Promise<HTMLImageElement | null> {
  const width = options.width ?? 640;
  const height = options.height ?? 800;
  const zoom = options.zoom ?? 1.05;
  const pixelRatio = options.pixelRatio ?? 2;

  try {
    const { SkinViewer } = await import('skinview3d');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const viewer = new SkinViewer({
      canvas,
      width,
      height,
      pixelRatio,
      preserveDrawingBuffer: true,
      enableControls: false,
    });
    try {
      viewer.autoRotate = false;
      // 冻结动画，取站姿第一帧
      (viewer as unknown as { animation: unknown }).animation = null;
      viewer.camera.zoom = zoom;
      viewer.camera.updateProjectionMatrix();
      if (skinUrl) {
        await viewer.loadSkin(skinUrl);
      }
      viewer.render();
      const dataUrl = canvas.toDataURL('image/png');
      return await loadImage(dataUrl);
    } finally {
      viewer.dispose();
    }
  } catch {
    return null;
  }
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
