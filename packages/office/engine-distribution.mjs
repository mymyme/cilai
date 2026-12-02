// 公布的原版发行文件与 SHA-256 均来自 TDF 对应版本的 metalink。
export const engineVersion = "26.2.7.3";
export const engineDistributions = {
  "darwin-arm64": {
    name: "LibreOffice_26.2.7_MacOS_aarch64.dmg",
    folder: "mac/aarch64",
    size: 297813809,
    sha256: "58601808ae2b919c82dc7c4d6a26389de0e167f344ca48e5b6c9189218eb95ae",
  },
  "darwin-x64": {
    name: "LibreOffice_26.2.7_MacOS_x86-64.dmg",
    folder: "mac/x86_64",
    size: 308070986,
    sha256: "26a830205c617cc624b2a83783ef46434a4d6c337c3a873f79c43012171f83de",
  },
  "win32-x64": {
    name: "LibreOffice_26.2.7_Win_x86-64.msi",
    folder: "win/x86_64",
    size: 373121024,
    sha256: "480fecf759fc6393bd614fbf43753eb95a8198fc1a065d41b727e3b664cd1e59",
  },
};
export const distributionURL = (dist) =>
  "https://download.documentfoundation.org/libreoffice/stable/26.2.7/" +
  dist.folder +
  "/" +
  dist.name;
