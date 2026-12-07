import type { PrecisionReferenceProfile } from './precision-reference.js';

// Identity is from the fixed HMPP asset in the selected work, not its editable display name.
const hmpp = {
  asset_digest: 'ba67223277bc11a63bd595c7c4f2e9ccf7d9aa20044d2ea624c19db40f22ce82',
  header_sha256: '6ba2f249b3a0fcc18de3685547bf132c574ced4c800604d8b674f86963d49a50',
};
const sourceHeader = 'src/header/armi.h';
const book = '鲲鹏 BoostKit 25.3.0 鲲鹏加速库文档 · HMPP 用户指南';
const bookIdentity = '文档版本 01（2026-08-13），PDF SHA-256：180e15de0e56f4eb7175fa4caadb47b784086ebef719802baca024f586601cad';
const online = 'https://www.hikunpeng.com/document/detail/en/kunpengaccel/media/hmpp/docs/hmpp/docs/en/api_reference.md';
const commonScope = '仅适用于已选源码 src/header/armi.h 中的精确接口声明，与固定 HMPP 2.5.2 库包及其已核验 hmppi.h 的对应精确接口；该方案不证明任一实现正确。';
const statusGap = '各库的成功、错误和边界状态须分别按本库资料核对，不把 HMPP 返回码套用于源码库。';

// Huawei's printed 15-number source lines are not rows: srcStep is 20 bytes.
const rgbSourcePattern = [11, 22, 33, 44, 55, 66, 77, 88, 22, 88, 77, 66, 55, 44, 33];
const rgbExpected = [
  [19, 134, 120, 52, 134, 120, 77, 100, 128, 79, 121, 135],
  [74, 134, 120, 67, 132, 88, 57, 121, 135, 18, 129, 140],
  [68, 121, 135, 33, 116, 136, 30, 134, 120, 63, 134, 120],
  [19, 134, 120, 52, 134, 120, 77, 100, 128, 79, 121, 135],
];

/** Reviewed, versioned domain data; the generic matcher does not branch on library names. */
export const precisionReferenceProfiles: readonly PrecisionReferenceProfile[] = [
  {
    match: {
      source: { header_path: sourceHeader, symbol: 'ippiCopyConstBorder_8u_C1R',
        signature: 'IppStatus ippiCopyConstBorder_8u_C1R(const Ipp8u* pSrc, int srcStep, IppiSize srcRoiSize, Ipp8u* pDst, int dstStep, IppiSize dstRoiSize, int topBorderHeight, int leftBorderWidth, Ipp8u value);' },
      comparison: { ...hmpp, symbol: 'HMPPI_CopyConstBorder_8u_C1R',
        signature: 'HmppResult HMPPI_CopyConstBorder_8u_C1R(const uint8_t *src, int32_t srcStep, HmppiSize srcRoiSize, uint8_t *dst, int32_t dstStep, HmppiSize dstRoiSize, int32_t topBorderHeight, int32_t leftBorderWidth, uint8_t value);' },
    },
    rule: {
      id: 'ippi-hmppi-copy-const-border-8u-c1r', revision: '1', scope: commonScope,
      criterion_origin: 'LOCAL',
      criterion_scope: '合法非重叠的 8u 单通道 ROI；非负上、左边界且完整源 ROI 放得进目标 ROI，步长以字节计；仅比较目标有效像素。',
      summary: {
        operation: '复制单通道图像并填充常量边框',
        reference: '把源图放在上、左边框之后，目标其余像素填指定常量。',
        pass: '目标有效区域逐像素与独立参考相等。',
      },
      reference_rule: '华为 CopyConstBorder 文档及其 8u_C1R 示例：将源 ROI 左上角放在目标坐标 (leftBorderWidth, topBorderHeight)，目标 ROI 内源矩形以外全部填 value；右、下边界分别为 dst.width-left-src.width、dst.height-top-src.height。各行按字节步长访问。',
      outputs: ['pDst 的 dstRoiSize 内每个 8u 像素；源复制区与四周常量边框均需核对，行填充不作为像素。'],
      pass_criteria: [
        'CorePilot 选定的工程判据：对满足上述范围的输入，独立构造目标 ROI，逐像素要求完全相等；不比较行填充。',
        '覆盖非对称边框、零宽边框、多个步长及手册 8u_C1R 3×4→11×12 示例；合法内存和状态分别核对。',
      ],
      evidence: [
        { source: '华为 HMPP 手册', path: book, detail: `${bookIdentity}；11.4.3.2.6，印刷页 657–659（PDF 第 316–318 页）；固定边框定义和 8u_C1R 示例。` },
        { source: '华为 HMPP 在线文档', path: online + '#copyconstborder', detail: 'CopyConstBorder：源与目标 ROI、字节步长、上左边框、常量值及 8u_C1R 示例。' },
      ],
      unresolved: [statusGap, '源目标重叠、尺寸不足或非法边框的行为不在此数值判据内。'],
    },
  },
  {
    match: {
      source: { header_path: sourceHeader, symbol: 'ippiRGBToYUV_8u_C3R',
        signature: 'IppStatus ippiRGBToYUV_8u_C3R(const Ipp8u* pSrc, int srcStep, Ipp8u* pDst, int dstStep, IppiSize roiSize);' },
      comparison: { ...hmpp, symbol: 'HMPPI_RGBToYUV_8u_C3R',
        signature: 'HmppResult HMPPI_RGBToYUV_8u_C3R(const uint8_t *src, int32_t srcStep, uint8_t *dst, int32_t dstStep, HmppiSize roiSize);' },
    },
    rule: {
      id: 'ippi-hmppi-rgb-to-yuv-8u-c3r', revision: '1', scope: commonScope,
      criterion_origin: 'LOCAL',
      criterion_scope: '覆盖 R、G、B 各为 0..255 的全部 8u 像素值；本方案使用源/目标不重叠、字节步长足够的三通道交错 ROI。只比较每行的 3×width 个有效输出字节，不比较填充。',
      summary: {
        operation: '将 RGB 像素转换为 YUV',
        reference: '按手册系数、偏置与饱和范围独立计算每个像素的 Y、U、V。',
        pass: '手册样例逐值相等；其他输入的整数参考值必须相等，非整数仅接受相邻两整数。',
      },
      reference_rule: '华为 RGBToYUV 文档的 R、G、B 输入为 0..255，按像素顺序输出 Y、U、V。用整数分子精确表示其展开式：Y=(299R+587G+114B)/1000；U=(-147R-289G+436B+128000)/1000；V=(615R-515G-100B+128000)/1000。各通道先裁至 [0,255] 得实数参考 z；手册给出的未加偏置范围约为 Y:[0,255]、U:[-112,112]、V:[-157,157]，U/V 加 128，V 饱和。采用展开系数，不把文档中的近似等式当作精确等式。',
      outputs: ['pDst 的 roiSize 内交错 Y、U、V 三个 8u 通道；每行只比较 3×width 个有效字节。'],
      pass_criteria: [
        'CorePilot 选定的工程判据：华为 4×4、srcStep=20、dstStep=15 的 HMPPI_RGBToYUV_8u_C3R 手册样例，按行读取并比较 48 个 ROI 输出，逐值等于手册结果；不比较行填充或 ROI 外的数据。',
        '其他合法输入逐像素逐通道比较：只接受 [floor(z), ceil(z)] 中的整数；z 为整数时必须精确相等。此区间是 CorePilot 工程判据，不是华为容差、统一 ±1 或正确舍入的承诺。即使结果在区间内，后续测试仍应记录实际差异。',
        '独立整数例：RGB=(0,0,0)→YUV=(0,128,128)，RGB=(255,255,255)→(255,128,128)。',
      ],
      evidence: [
        { source: '华为 HMPP 手册', path: book, detail: `${bookIdentity}；11.4.3.4.8，印刷页 746–748（PDF 第 405–407 页）：RGBToYUV 公式、偏置、范围和 8u_C3R 4×4 示例。` },
        { source: '华为 HMPP 在线文档', path: 'https://www.hikunpeng.com/doc_center/source/en/kunpengboostkithistory/2300/accel/kunpengaccel_hmpp_06_0221.html', detail: 'RGBToYUV 同一 4×4 像素阶样例及公式；srcStep=20、dstStep=15，打印的 15 个数字不是源图一行的步长。' },
        { source: '华为手册样例数据', path: book, detail: `${bookIdentity}；11.4.3.4.8，印刷页 747–748（PDF 第 406–407 页）。4×4 输入缓冲为 [11,22,33,44,55,66,77,88,22,88,77,66,55,44,33] 重复 6 次；字节步长 20。输出每行有效 12 值依次为 [19,134,120,52,134,120,77,100,128,79,121,135]；[74,134,120,67,132,88,57,121,135,18,129,140]；[68,121,135,33,116,136,30,134,120,63,134,120]；[19,134,120,52,134,120,77,100,128,79,121,135]。目标字节步长 15，忽略每行填充。` },
        { source: 'CorePilot 工程判据', path: 'CorePilot 内置参考规则', detail: '对手册样例选逐值相等，其他合法像素的整数参考值须相等，非整数选相邻两整数；这是本地判据而非厂商给定数值容差。' },
      ],
      unresolved: [statusGap, '华为资料未在此接口规则中明确一般输入的量化方式或数值容差；区间内的实际差异仍需记录和审阅。',
        '本次资料未确定源、目标缓冲区能否完全或部分重叠；非重叠是本方案的内存布局范围，并非认定重叠非法。'],
      examples: [{
        name: '华为手册 8u_C3R 4×4', symbol: 'HMPPI_RGBToYUV_8u_C3R',
        roi: { width: 4, height: 4 }, src_step_bytes: 20, dst_step_bytes: 15,
        src_bytes: Array.from({ length: 6 }, () => rgbSourcePattern).flat(),
        expected_roi_rows: rgbExpected,
      }],
    },
  },
  {
    match: {
      source: { header_path: sourceHeader, symbol: 'ippiThreshold_LTValGTVal_16s_C1R',
        signature: 'IppStatus ippiThreshold_LTValGTVal_16s_C1R(const Ipp16s* pSrc, int srcStep, Ipp16s* pDst, int dstStep, IppiSize roiSize, Ipp16s thresholdLT, Ipp16s valueLT, Ipp16s thresholdGT, Ipp16s valueGT);' },
      comparison: { ...hmpp, symbol: 'HMPPI_Threshold_LTValGTVal_16s_C1R',
        signature: 'HmppResult HMPPI_Threshold_LTValGTVal_16s_C1R(const int16_t *src, int32_t srcStep, int16_t *dst, int32_t dstStep, HmppiSize roiSize, int16_t thresholdLT, int16_t valueLT, int16_t thresholdGT, int16_t valueGT);' },
    },
    rule: {
      id: 'ippi-hmppi-threshold-ltvalgtval-16s-c1r', revision: '1', scope: commonScope,
      criterion_origin: 'LOCAL',
      criterion_scope: '合法非重叠的 16s 单通道 ROI，仅选择 thresholdLT < thresholdGT；以字节计的步长满足数据类型对齐与有效 ROI，状态另行核对。',
      summary: {
        operation: '按上下阈值替换单通道像素',
        reference: '低于下限替换为低值，高于上限替换为高值，其余保留原值。',
        pass: '目标有效区域逐像素与独立参考相等，包含两端阈值。',
      },
      reference_rule: '华为 Threshold_LTValGTVal 文档：对于 thresholdLT < thresholdGT，逐个 16s 源像素 x，x < thresholdLT 时输出 valueLT；x > thresholdGT 时输出 valueGT；其余输出 x，故恰等于任一阈值时保留原值。按字节步长访问单通道 ROI。',
      outputs: ['pDst 的 roiSize 内每个 16s 像素；不把行填充当作像素。'],
      pass_criteria: [
        'CorePilot 选定的工程判据：逐像素与独立分段参考完全相等；覆盖两个阈值、阈值内外、负值和 16s 边界，且按有效 ROI 比较。',
        '核对文档示例时，示例调用的是 16u_C3R，不将其输出误标为 16s_C1R 的官方直接示例。',
      ],
      evidence: [
        { source: '华为 HMPP 手册', path: book, detail: `${bookIdentity}；11.4.3.2.20，印刷页 698–702（PDF 第 357–361 页）：分段公式、16s_C1R 声明；示例实际为 16u_C3R。` },
        { source: '华为 HMPP 在线文档', path: 'https://www.hikunpeng.com/doc_center/source/en/kunpengboostkithistory/2300/accel/kunpengaccel_hmpp_06_0197.html', detail: 'Threshold_LTValGTVal 文本及 16s_C1R 声明：小于下阈值、大于上阈值分别替换，其余保留。' },
      ],
      unresolved: [statusGap, '手册错误码表称 thresholdLT < thresholdGT 为错误，但同节 16u_C3R 示例以 2 < 9 成功，二者矛盾；相等、逆序及相关状态行为须另行核对。'],
    },
  },
];
