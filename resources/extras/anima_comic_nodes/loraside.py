"""側支 LoRA（2026-12-06）：forward 時才加上去（y = Wx + BAx），不合併進權重。

為什麼要這個：參考工作流作者在 viggle_turbo.py 裡註明——Qwen-Image 2.1 的蒸餾 LoRA（4／5／6 步、
viggle-turbo）用 LoraLoaderModelOnly 合併進權重時，bf16 只剩約 70% 的更新量；int8 量化權重雖然全部
保留，但會多出約 4 倍大小的雜訊。改走 side branch（forward hook）就沒有這個問題。

適用範圍（由繪匣的 graphs.rs 決定，只給蒸餾／加速 LoRA 用，風格 LoRA 照舊合併）：
  ＊ 只支援 diffusers 格式：key 是 transformer.*.lora_A.weight（viggle、p_qwen 那幾顆就是）
  ＊ 其他格式（Comfy／Kohya 的 diffusion_model.*）在節點內部就地退回合併，不會「開了側支反而沒作用」
  ＊ 這個版本的 ComfyUI 沒有 wrapper API 時也一樣退回合併：寧可畫得出來，也不要整張圖報錯
"""
import json

import folder_paths
import torch
import torch.nn.functional as F

_KEY_PREFIX = "transformer."
_KEY_SUFFIX = ".lora_A.weight"
_counter = 0


def lora_pairs(sd, meta, strength):
    """diffusers 格式的 LoRA → {模組名: [A, B*scale]}；不是這個格式就回空字典。"""
    cfg = {}
    try:
        cfg = json.loads((meta or {}).get("lora_adapter_metadata", "{}") or "{}")
    except ValueError:
        cfg = {}
    alpha = cfg.get("transformer.lora_alpha", 1) or 1
    rank = cfg.get("transformer.r", 1) or 1
    scale = float(strength) * float(alpha) / float(rank)
    out = {}
    for k, a in sd.items():
        if not (k.startswith(_KEY_PREFIX) and k.endswith(_KEY_SUFFIX)):
            continue
        b = sd.get(k.replace("lora_A", "lora_B"))
        if b is None:
            continue
        out[k[len(_KEY_PREFIX): -len(_KEY_SUFFIX)]] = [a, b * scale]
    return out


def merge_lora(model, lora_name, strength):
    """退路：跟 ComfyUI 的 LoraLoaderModelOnly 一樣，把 LoRA 合併進權重。"""
    import comfy.sd
    import comfy.utils

    sd = comfy.utils.load_torch_file(folder_paths.get_full_path_or_raise("loras", lora_name))
    patched, _ = comfy.sd.load_lora_for_models(model, None, sd, float(strength), 0.0)
    return patched if patched is not None else model


def _fwd(x, ab):
    return F.linear(F.linear(x, ab[0].to(x.dtype)), ab[1].to(x.dtype))


def _add_hook(mod, ab):
    return mod.register_forward_hook(lambda m, inp, out: out + _fwd(inp[0], ab))


def _add_mlp_hooks(mlp, gate, up, down):
    """fused SwiGLU：gate_up 是 [gate; proj] 兩塊疊起來，out 走 int8/fp16 kernel 繞過 hook，
    所以 down 那一支要從（已經加上 LoRA 的）gate_up 輸出算回去（跟 viggle_turbo.py 同一招）。"""
    held = {}

    def gate_up_hook(m, inp, out):
        held["gu"] = out + torch.cat([_fwd(inp[0], gate), _fwd(inp[0], up)], -1)
        return held["gu"]

    def mlp_hook(m, inp, out):
        g, u = held.pop("gu").chunk(2, -1)
        return out + _fwd(F.silu(g) * u, down)

    return [mlp.gate_up.register_forward_hook(gate_up_hook), mlp.register_forward_hook(mlp_hook)]


def run_with_lora(lora, executor, *args, **kwargs):
    dm = executor.class_obj
    hooks = []
    x = args[0]
    for ab in lora.values():
        for i in (0, 1):
            if ab[i].device != x.device:
                ab[i] = ab[i].to(x.device)
    for name, ab in lora.items():
        parent, _, leaf = name.rpartition(".")
        try:
            mod = dm.get_submodule(parent)
        except AttributeError:
            continue
        if not getattr(mod, "fused", False):
            try:
                hooks.append(_add_hook(dm.get_submodule(name), ab))
            except AttributeError:
                continue
        elif leaf == "out" and (parent + ".gate_layer") in lora and (parent + ".proj") in lora:
            hooks += _add_mlp_hooks(mod, lora[parent + ".gate_layer"], lora[parent + ".proj"], ab)
    try:
        # 這個 diffusion model 跟其他 MODEL 輸出共用：hook 不能活過這次呼叫
        return executor(*args, **kwargs)
    finally:
        for hk in hooks:
            hk.remove()


class AnimaLoraSide:
    """側支 LoRA：不合併進權重，forward 時加上去。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "lora_name": (folder_paths.get_filename_list("loras"), {"tooltip": "diffusers 格式的 LoRA（transformer.*.lora_A.weight）"}),
                "strength": ("FLOAT", {"default": 1.0, "min": -4.0, "max": 4.0, "step": 0.05, "tooltip": "蒸餾 LoRA 維持 1.0"}),
            }
        }

    RETURN_TYPE = ("MODEL",)
    RETURN_TYPES = ("MODEL",)
    FUNCTION = "load"
    CATEGORY = "loaders"
    DESCRIPTION = "側支 LoRA：y = Wx + BAx，不合併進權重（量化過的權重上雜訊更少）。不是 diffusers 格式時自動退回合併。"

    def load(self, model, lora_name, strength):
        global _counter
        try:
            import comfy.patcher_extension
            import comfy.utils

            sd, meta = comfy.utils.load_torch_file(folder_paths.get_full_path_or_raise("loras", lora_name), return_metadata=True)
            lora = lora_pairs(sd, meta, strength)
            if not lora:
                print(f"[AnimaLoraSide] {lora_name} 不是 diffusers 格式，退回合併載入")
                return (merge_lora(model, lora_name, strength),)
            patched = model.clone()
            _counter += 1
            patched.add_wrapper_with_key(
                comfy.patcher_extension.WrappersMP.DIFFUSION_MODEL,
                f"anima_lora_side_{_counter}",
                lambda executor, *a, **kw: run_with_lora(lora, executor, *a, **kw),
            )
            return (patched,)
        except Exception as e:  # 任何版本差異都退回合併，不要讓整張圖失敗
            print(f"[AnimaLoraSide] 側支掛不上（{e!r}），退回合併載入")
            try:
                return (merge_lora(model, lora_name, strength),)
            except Exception as e2:
                print(f"[AnimaLoraSide] 合併也失敗：{e2!r}")
                return (model,)


NODE_CLASS_MAPPINGS = {"AnimaLoraSide": AnimaLoraSide}
NODE_DISPLAY_NAME_MAPPINGS = {"AnimaLoraSide": "Anima 側支 LoRA（不合併進權重）"}
