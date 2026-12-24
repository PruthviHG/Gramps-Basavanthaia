#!/usr/bin/env python3
"""
GPU sanity check, run by run.bat inside the AI engine's environment.
Exit codes: 0 = GPU works, 3 = PyTorch cannot use the GPU (run.bat then installs the CUDA 12.8 build),
            4 = PyTorch itself is broken or missing.
"""
import sys

try:
    import torch
except Exception as e:  # noqa: BLE001
    print("       PyTorch could not be imported:", e)
    sys.exit(4)

print(f"       PyTorch {torch.__version__}, built for CUDA {torch.version.cuda}")
if not torch.cuda.is_available():
    print("       PyTorch says no usable GPU (this is a CPU-only build or the build is too old for your card).")
    sys.exit(3)

name = torch.cuda.get_device_name(0)
cap = torch.cuda.get_device_capability(0)
arch = f"sm_{cap[0]}{cap[1]}"
archs = torch.cuda.get_arch_list()
print(f"       GPU: {name} ({arch}); this PyTorch includes: {' '.join(archs)}")
if arch not in archs:
    print(f"       This PyTorch has no code for {arch}.")
    sys.exit(3)
try:
    x = torch.randn(512, 512, device="cuda", dtype=torch.float16)
    y = (x @ x).sum().item()
    torch.cuda.synchronize()
except Exception as e:  # noqa: BLE001
    print("       A test calculation on the GPU failed:", str(e)[:200])
    sys.exit(3)
free, total = torch.cuda.mem_get_info()
print(f"       GPU test passed. Memory free: {free // 2**20} MB of {total // 2**20} MB.")
sys.exit(0)
