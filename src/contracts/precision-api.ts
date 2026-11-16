/** Names checked against the three vendor headers and the existing accuracy drivers; execution support is separate. */
const HISTORICAL_APIS = [
  ['ippiConvert_8s64f_C1R', 'HMPPI_Convert_8s64f_C1R', '有符号 8 位整数转 64 位浮点', '单行全部 256 个输入值；独立精确整数参考'],
  ['ippiMean_16s_C3R', 'HMPPI_Mean_16s_C3R', '16 位三通道均值', '历史调用存在；测试条件与语义需按本次运行复核'],
  ['ippiMean_32f_C1R', 'HMPPI_Mean_32f_C1R', '32 位单通道均值', '不同 hint 精度路径可能不同'],
  ['ippiMean_32f_C3CMR', 'HMPPI_Mean_32f_C3CMR', '32 位掩码通道均值', '须固定掩码、通道和有效像素'],
  ['ippiSub_32f_C1R', 'HMPPI_Sub_32f_C1R', '32 位单通道减法', '运算顺序为第二个输入减第一个输入'],
  ['ippiAdd_32f_C3R', 'HMPPI_Add_32f_C3R', '32 位三通道加法', '须固定浮点舍入及输入布局'],
  ['ippiMean_StdDev_32f_C1R', 'HMPPI_Mean_StdDev_32f_C1R', '32 位均值与标准差', '须确认总体标准差和数值误差条件'],
  ['ippiConvert_32s32f_C1R', 'HMPPI_Convert_32s32f_C1R', '32 位整数转 32 位浮点', '需区分数学误差与正确舍入误差'],
  ['ippiMean_8u_C3CMR', 'HMPPI_Mean_8u_C3CMR', '8 位掩码通道均值', '须固定掩码、通道和有效像素'],
  ['ippiDistanceTransform_3x3_8u32f_C1R', 'HMPPI_DistanceTransform_3x3_8u32f_C1R', '3×3 距离变换', 'HMPPI 权重布局与其他库不同，需显式适配'],
  ['ippiScaleC_64f_C1R', 'HMPPI_ScaleC_64f_C1R', '64 位线性变换', '须固定乘加和舍入口径'],
  ['ippiDilate3x3_64f_C1R', 'HMPPI_Dilate3x3_64f_C1R', '64 位 3×3 膨胀', '须固定 ROI 的邻域边界及特殊浮点语义'],
] as const;

export const PRECISION_APIS = HISTORICAL_APIS.map(([name, hmppi, label, scope]) => ({
  id: name === 'ippiConvert_8s64f_C1R' ? 'convert-8s64f-c1r' : name,
  name: label, logical_api: name, ft: name, hmppi, intel: name, scope,
  local_intel: name === 'ippiConvert_8s64f_C1R', arm: false,
}));
