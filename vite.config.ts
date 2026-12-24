import { defineConfig } from 'vite';

export default defineConfig({
  // 相对路径，便于部署到 GitHub Pages 的子目录
  base: './',
  // 数据和 Python 环境文件多且大，不需要热更新
  server: { watch: { ignored: ['**/data/**', '**/.venv/**', '**/public/volumes/**'] } },
});
