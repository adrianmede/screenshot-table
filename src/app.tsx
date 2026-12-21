import { PropsWithChildren } from 'react'
import Taro, { useLaunch } from '@tarojs/taro'
import './app.scss'

export default function App({ children }: PropsWithChildren) {
  useLaunch(() => {
    Taro.cloud.init(CLOUD_ENV_ID ? { env: CLOUD_ENV_ID } : {})
  })
  return children
}
