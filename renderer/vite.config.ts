import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";

/**
 * CreaOne 前端 Vite 构建配置
 * 设置 base: "./" 以确保 Electron 生产环境下通过 file:// 协议正确加载静态资源
 */

/**
 * 生产构建的内容安全策略。渲染层只从自身加载脚本与样式；数据与图片附件经回环地址上的运行时读写，
 * 所以运行时地址必须出现在 connect-src、img-src 与 media-src 里；样式需要内联（React 的行内样式），
 * 图片另允许 data: 与 blob:（附件预览与截图），默认禁止任意第三方 https: 外图以防提示词注入静默外泄。
 * connect-src 不含 'self'：页面由 file:// 加载，'self' 等于放行读取任意本地文件。
 */
export const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http://127.0.0.1:*",
  "media-src 'self' blob: http://127.0.0.1:*",
  "font-src 'self' data:",
  "connect-src http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-src 'none'"
].join("; ");

/** 仅生产构建注入 CSP：开发服务器依赖内联脚本与热更新，不能套用同一策略。 */
export function contentSecurityPolicyPlugin(): Plugin {
  return {
    name: "creaone-content-security-policy",
    apply: "build",
    transformIndexHtml(html) {
      return html.replace(
        "<title>",
        `<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}" />\n    <title>`
      );
    }
  };
}

export default defineConfig({
  plugins: [react(), contentSecurityPolicyPlugin()],
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: { manualChunks: { react: ["react", "react-dom/client"], markdown: ["react-markdown", "remark-gfm"] } }
    }
  },
  server: {
    fs: { allow: [".", "../common"] },
    port: 5173,
    strictPort: true
  }
});
