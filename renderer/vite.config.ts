import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * CreaOne 前端 Vite 构建配置
 * 设置 base: "./" 以确保 Electron 生产环境下通过 file:// 协议正确加载静态资源
 */
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: true
  },
  server: {
    port: 5173,
    strictPort: true
  }
});
