/** 内部交付清单，不包含业务项目数据；源码状态必须如实说明，不能只写一个可能过期的 Git HEAD。 */
export interface ReleaseManifest {
  version: 1 | 2 | 3;
  kind: "internal-source-release";
  application: { name: string; version: string; private: true };
  createdAt: string;
  sourceState: "working-tree";
  nodeVersion: string;
  platform: string;
  architecture: string;
  lockHash: string;
  sourceHash: string;
  files: { path: string; sha256: string; bytes: number }[];
  distribution: {
    dependencies: "npm-ci-required";
    javaHelper: "explicit-build-required";
    pythonHelper: "included-source-runtime-required";
    /** v2含Go助手源码，二进制仍须在目标机显式构建，不谎称捆绑Go运行时。 */
    goHelper?: "explicit-build-required";
    publicRelease: "not-authorized";
  };
}
