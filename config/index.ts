import { defineConfig } from '@tarojs/cli'
import devConfig from './dev'
import prodConfig from './prod'

export default defineConfig({
  projectName: 'screenshot-table',
  date: '2026-12-20',
  designWidth: 750,
  deviceRatio: { 640: 2.34 / 2, 750: 1, 828: 1.81 / 2 },
  sourceRoot: 'src',
  outputRoot: 'dist',
  framework: 'react',
  plugins: ['@tarojs/plugin-framework-react'],
  compiler: 'webpack5',
  defineConstants: { CLOUD_ENV_ID: JSON.stringify(process.env.TARO_APP_CLOUD_ENV_ID || '') },
  copy: { options: {}, patterns: [{ from: 'src/assets/share.png', to: 'dist/assets/share.png' }] },
  mini: { postcss: { pxtransform: { enable: true }, cssModules: { enable: false } } },
  h5: { publicPath: '/', staticDirectory: 'static' },
  ...process.env.NODE_ENV === 'development' ? devConfig : prodConfig
})
