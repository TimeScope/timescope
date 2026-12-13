<#
.SYNOPSIS
Build the opt-in Windows desktop preview with both Cesium renderers.
.DESCRIPTION
Pass an unpacked renderer package to build the frontend, or omit RendererPath
to embed the existing frontend/dist-webgpu. The shipping Tauri configuration
and the default WebGL-only frontend are unchanged.
#>
param([string]$RendererPath)

$ErrorActionPreference = "Stop"
if ($RendererPath) {
    $RendererPath = (Resolve-Path -LiteralPath $RendererPath).Path
}
$previousConfig = $env:TAURI_CONFIG
Push-Location -LiteralPath (Resolve-Path "$PSScriptRoot\..")
try {
    if ($RendererPath) {
        npm --prefix frontend run build:webgpu -- "$RendererPath"
        if ($LASTEXITCODE) { throw "Renderer preview frontend build failed" }
    }
    foreach ($asset in "index.html", "cesium/Workers", "cesium-webgpu/Workers") {
        if (!(Test-Path -LiteralPath "frontend/dist-webgpu/$asset")) {
            throw "Missing $asset in the dual build. Pass -RendererPath to rebuild it."
        }
    }
    $env:TAURI_CONFIG = (@{
        identifier = "org.timescope.rendererchoice"
        build = @{frontendDist = "../frontend/dist-webgpu"}
    } | ConvertTo-Json -Compress)
    cargo build --release --locked -j 3 -p timescope-desktop
    if ($LASTEXITCODE) { throw "Desktop preview compilation failed" }
} finally {
    $env:TAURI_CONFIG = $previousConfig
    Pop-Location
}
