import { PropsWithChildren } from 'react'
import Taro from '@tarojs/taro'
import './app.scss'

export default function App({ children }: PropsWithChildren) {
  Taro.cloud.init({ env: '请替换为云开发环境 ID', traceUser: true })
  return children
}
