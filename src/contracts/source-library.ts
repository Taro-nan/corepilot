/** 源码仓库与二进制库包对外契约；前端与 CLI 共用。 */

/** 远程执行机器上的源码上传固定根目录；界面不提供修改。 */
export const SOURCE_UPLOAD_ROOT = '/home/chenmn/phyopt-work/baselib';
/** 远程执行机器上的库包上传固定根目录；界面不提供修改。 */
export const ASSET_UPLOAD_ROOT = '/home/chenmn/phyopt-work/libpkg';
export type AssetArchiveFormat = 'zip' | 'tar' | 'tar.gz';

export interface SourceRepository {
  source_id: string;
  name: string;
  repository_root: string;
  created_at: string;
  /** 源码所在执行机器；旧的本机登记记录为 null。 */
  machine_id: string | null;
  machine_name: string | null;
  /** 管理员软移除时间；为空表示正常可用。 */
  removed_at: string | null;
  /** 现场读取；没有 .git 时为 null。远程仓库列表不读取分支，值为 null。 */
  branch: string | null;
  commit: string | null;
}

export interface LibraryAsset {
  asset_id: string;
  name: string;
  version: string;
  category: string | null;
  sha256: string | null;
  architecture: string | null;
  needed: string[];
  created_at: string;
  file_count: number;
  bytes: number;
  /** 上传到的执行机器；旧的本机库包为 null。 */
  machine_id: string | null;
  machine_name: string | null;
  /** 远程库包目录；旧的本机库包为 null。 */
  repository_root: string | null;
}

export interface AssetDraftInput {
  name: string;
  version: string;
  category?: string | null;
}

export interface SourceInput {
  name: string;
  /** 兼容旧的本机源码登记；新界面不再使用。 */
  repository_root?: string;
}

/** 远程源码上传：先传压缩包，成功后才写入数据库。 */
export interface SourceUploadInput {
  name: string;
  machine_id: string;
}

export interface AssetListFilter {
  architecture?: string;
}