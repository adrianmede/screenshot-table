export default {
  pages: ['pages/index/index'],
  window: { navigationBarTitleText: '截图变表格', navigationBarBackgroundColor: '#f7f8fa', navigationBarTextStyle: 'black', backgroundColor: '#f7f8fa' },
  permission: { 'scope.writePhotosAlbum': { desc: '用于保存生成的表格文件' } },
  requiredPrivateInfos: ['chooseImage'],
  lazyCodeLoading: 'requiredComponents',
  enableShareAppMessage: true,
  enableShareTimeline: true
}
