# screenshot-table

截图变表格微信小程序一期。用户拍照或选择截图，云函数把图片交给智谱视觉模型识别，前端展示可编辑预览并生成标准 `.xlsx` 文件。图片识别成功或失败后都由云函数 finally 删除临时图片。

## 已实现

- Taro + React 微信小程序页面
- 智谱视觉模型只在 `recognize` 云函数调用，Key 使用云函数环境变量 `ZHIPU_API_KEY`
- 识别结果 JSON 校验，低置信度标记人工复核
- 每个用户免费 3 次，服务端限流。单次 2.9 元和月卡 19.9 元的订单、查单和权益发放均在 `payment` 云函数处理
- 默认 `MOCK_PAYMENT=1` 只用于开发自测。正式环境必须接官方服务端查单并把 `MOCK_PAYMENT` 设为 `0`
- 识别后的截图删除，页面提供隐私说明和分享卡配置
- 预览结果写入标准 OOXML `.xlsx` 压缩包，可在 Excel/WPS 中继续编辑

## 部署清单

1. 微信开发者工具打开项目根目录，填写自己的 AppID。
2. 开通云开发并创建环境，把 `src/app.tsx` 中的环境 ID 替换为实际值。
3. 部署 `cloudfunctions/recognize` 和 `cloudfunctions/payment`，在云函数环境变量设置 `ZHIPU_API_KEY`、可选 `ZHIPU_VISION_MODEL`。正式虚拟支付还要设置 `WX_APPID`、`WX_APP_SECRET`、`WX_PAY_APP_KEY`、`WX_PAY_OFFER_ID`、`WX_PAY_SINGLE_PRODUCT_ID`、`WX_PAY_MONTHLY_PRODUCT_ID`、`WX_PAY_ENV`，可选设置 `WX_VIRTUAL_PAYMENT_MODE`，默认值为微信虚拟支付的 `short_series_goods`。生产环境设置 `MOCK_PAYMENT=0`。两个套餐必须使用不同的商品 ID。
4. 创建数据库集合 `users`、`rate_limits`、`payment_orders`，按 openid 做服务端读写权限。不要给客户端直接写支付订单或权益集合的权限。
5. 在微信支付商户后台配置商品和服务端查单凭证，先用沙箱完成一笔真实订单验证，再切正式环境。
6. 执行 `npm install`、`npm run typecheck`、`npm test`、`npm run build:weapp`，把 `dist` 导入微信开发者工具验收。

## 验收边界

本仓库已完成代码级预验。智谱真实 Key、微信云环境、微信支付沙箱和真机相机权限需要在用户账号环境中联调，未配置这些信息时不会宣称真实链路通过。
