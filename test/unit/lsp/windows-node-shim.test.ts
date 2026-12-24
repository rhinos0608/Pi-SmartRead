import { describe, expect, it } from "vitest";
import { normalizeWindowsNodeShim } from "../../../src/lsp/windows-node-shim.js";
const root = "C:\\workspace with spaces";
const bin = root + "\\node_modules\\.bin";
const shim = bin + "\\server.cmd";
const target = root + "\\node_modules\\server-package\\lib\\cli.mjs";
const node = "C:\\Program Files\\nodejs\\node.exe";
const source = '@ECHO off\r\nSET dp0=%~dp0\r\nSET "_prog=node"\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\..\\server-package\\lib\\cli.mjs" %*\r\n';
const io={exists:(p:string)=>[shim,target].includes(p),read:()=>source};
describe("Windows npm LSP shims",()=>{
  it("launches the npm entry directly, keeping spaces and arguments literal",()=>{
    expect(normalizeWindowsNodeShim("server",["--stdio","x&y"],root,{Path:bin},"win32",node,io))
      .toEqual({command:node,args:[target,"--stdio","x&y"]});
  });
  it("handles explicit .cmd and extensionless .bin paths",()=>{
    for(const command of [shim,bin+"\\server"])
      expect(normalizeWindowsNodeShim(command,["--stdio"],root,{},"win32",node,io))
        .toEqual({command:node,args:[target,"--stdio"]});
  });
  it("does not reinterpret arbitrary batch code or native executables",()=>{
    expect(normalizeWindowsNodeShim(shim,[],root,{},"win32",node,{...io,read:()=> "echo arbitrary"}))
      .toEqual({command:shim,args:[]});
    expect(normalizeWindowsNodeShim("server.exe",[],root,{Path:bin},"win32",node,io))
      .toEqual({command:"server.exe",args:[]});
    expect(normalizeWindowsNodeShim("server",[],root,{Path:bin},"linux",node,io))
      .toEqual({command:"server",args:[]});
  });
  it("does not shadow an earlier native executable",()=>{
    const earlier="C:\\first";
    expect(normalizeWindowsNodeShim("server",[],root,{Path:earlier+";"+bin},"win32",node,{
      ...io,exists:p=>p===earlier+"\\server.exe"||io.exists(p)
    })).toEqual({command:"server",args:[]});
  });
});
