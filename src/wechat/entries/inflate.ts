/**
 * 微信小程序 vendor 入口：zlib / ZIP 解压（fflate）。
 * 供 miniprogram/subpackages/omr/utils/pdfimage.js、cloud-omr.js 与 mxl.js 使用；
 * 小程序运行时没有 Node 的 zlib，fflate 已是仓库既有依赖（performance 入口同源）。
 */
export { Unzip, UnzipInflate, unzlibSync } from "fflate";
