#!/usr/bin/env python3
"""
Embedding server for Clowder AI memory system.

Backends: MLX (macOS GPU) → fastembed/ONNX (CPU/CUDA) → sentence-transformers.
Env vars: EMBED_PORT, EMBED_MODEL (MLX), EMBED_ONNX_MODEL (fastembed), EMBED_DIM.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import platform
import signal
import sys
import time
import uuid
from pathlib import Path
from typing import List

import numpy as np
import uvicorn
from embedding_generation import read_deployment, verify_model_artifacts
from embed_runtime_policy import (
    AdmissionError,
    EmbeddingAdmissionController,
    MemoryBudgetExceeded,
    MemoryMetricUnavailable,
    MlxMemoryEnvelope,
    TransientOvershoot,
)
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

log = logging.getLogger("embed-api")

app = FastAPI(title="Clowder AI Embedding Server (MLX)")


@app.on_event("startup")
async def _emit_ready_marker():
    """Print a marker line so the TS parent process can fire 'started' the
    moment uvicorn finishes binding the port — push-based fast path that
    replaces a 5s polling delay. Matches the marker constant in
    packages/api/src/domains/services/service-logs.ts (wireUpSidecarReadyListener).
    Falls back to uvicorn's own 'Uvicorn running on http' line if this hook
    doesn't run for any reason.
    """
    print("__CATCAFE_SIDECAR_READY__", flush=True)


app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_methods=["POST", "GET"],
    allow_headers=["*"],
)

# ─── Global state ──────────────────────────────────────────────────

mlx_model = None
mlx_tokenizer = None
model_name: str = ""
embed_dim: int = 768
model_loaded: bool = False
_backend: str = "mlx-embeddings"
_started_at: float = time.time()
_encoder_instance = uuid.uuid4().hex
_request_count: int = 0
_last_embed_ms: float | None = None
_admission: EmbeddingAdmissionController | None = None
_memory_envelope: MlxMemoryEnvelope | None = None
_resource_exit_scheduled = False
_generation_id = 'g0'
_representation_recipe: dict | None = None
_representation_fingerprint: str | None = None

MAX_BATCH_SIZE = 64
MAX_TEXT_LENGTH = 8192
MAX_QUEUE_DEPTH = 8
DEFAULT_REQUEST_TIMEOUT_MS = 3000
MAX_REQUEST_TIMEOUT_MS = 120000
MAX_MODEL_MEM_MB = 800

# Lightweight fallback: fastembed (ONNX Runtime, no torch needed)
_use_fastembed = False
_fe_model = None
_onnx_device = "cpu"

# Heavy fallback: sentence-transformers + MPS/CUDA/CPU (needs torch)
_use_fallback = False
_st_model = None
_fallback_device: str = ""


def _env_truthy(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _is_apple_silicon() -> bool:
    return platform.system() == "Darwin" and platform.machine() == "arm64"


def _allow_sentence_transformers_fallback() -> bool:
    if "EMBED_ALLOW_ST_FALLBACK" in os.environ:
        return _env_truthy("EMBED_ALLOW_ST_FALLBACK")
    return not _is_apple_silicon()


def _process_max_rss_bytes() -> int:
    """Return process max RSS in bytes (macOS reports bytes, Linux reports KiB).
    Returns 0 on Windows where the resource module is unavailable."""
    try:
        import resource

        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if sys.platform == "darwin":
            return int(rss)
        return int(rss * 1024)
    except ImportError:
        return 0


# ─── Request/Response models ──────────────────────────────────────


class EmbedRequest(BaseModel):
    include_admission_timing: bool = False
    input: str | List[str] = Field(..., description="Text or list of texts to embed")
    representation_fingerprint: str | None = Field(default=None, pattern=r'^[a-f0-9]{64}$')
    model: str = Field(
        default="", description="Model identifier (ignored, uses server model)"
    )
    deadline_ms: int | None = Field(
        default=None,
        gt=0,
        description="Absolute Unix deadline in milliseconds; server clamps it to its maximum timeout",
    )
    max_model_mem_mb: int | None = Field(
        default=None,
        gt=0,
        description="Per-request memory ceiling; may lower but never raise the process ceiling",
    )


class EmbedResponse(BaseModel):
    object: str = "list"
    data: List[dict]
    model: str
    usage: dict
    admission: dict | None = None
    generation_id: str = 'g0'
    representation_fingerprint: str | None = None
    dim: int


# ─── Endpoints ────────────────────────────────────────────────────


def _host_queue_ns() -> int:
    # libuv's process.hrtime() uses Darwin's continuous raw clock. Python
    # time.monotonic_ns() there is uptime and excludes accumulated sleep.
    if sys.platform == "darwin":
        return time.clock_gettime_ns(time.CLOCK_MONOTONIC_RAW)
    return time.monotonic_ns()


@app.post("/v1/embeddings")
async def create_embeddings(req: EmbedRequest, request: Request):
    """OpenAI-compatible embedding endpoint."""
    global _request_count, _last_embed_ms
    if not model_loaded:
        raise HTTPException(503, detail="Model not loaded yet")
    if req.representation_fingerprint != _representation_fingerprint:
        raise HTTPException(409, detail='Embedding representation identity mismatch')
    if _admission is None:
        raise HTTPException(503, detail="Embedding admission policy not initialized")

    texts = [req.input] if isinstance(req.input, str) else req.input
    if len(texts) == 0:
        raise HTTPException(400, detail="Empty input")
    if len(texts) > MAX_BATCH_SIZE:
        raise HTTPException(
            400, detail=f"Batch too large ({len(texts)}, max {MAX_BATCH_SIZE})"
        )

    memory_shape = {
        "batch_size": len(texts),
        "request_chars_total": sum(map(len, texts)),
        "request_chars_max": max(map(len, texts)),
        "token_batch": None,
        "padded_token_width": None,
        "configured_token_limit": (
            _representation_recipe["tokenLimit"] if _representation_recipe else None
        ),
    }
    # Truncate long texts
    texts = [t[:MAX_TEXT_LENGTH] for t in texts]
    memory_shape.update(
        encode_chars_total=sum(map(len, texts)), encode_chars_max=max(map(len, texts))
    )

    start_ms = time.time() * 1000
    guard_phase = "pre"
    queued_ns = _host_queue_ns() if req.include_admission_timing else None
    try:
        async with _admission.admit(
            deadline_ms=req.deadline_ms,
            is_disconnected=request.is_disconnected,
        ) as assert_still_wanted:
            admitted_ns = _host_queue_ns() if queued_ns is not None else None
            # Not handled: if this task were cancelled while a guard or encode
            # thread is still running, the slot would be released early and
            # the thread's verdict dropped. Nothing in the deployed stack
            # cancels a request task while serving; see the task-cancellation
            # section of docs/evidence/2026-11-15-embed-envelope-transient/README.md.
            if _memory_envelope is not None:
                settled = await asyncio.to_thread(
                    _memory_envelope.assert_within_budget,
                    req.max_model_mem_mb,
                )
                _log_transient_overshoot(settled, guard_phase, memory_shape)
                if settled is not None:
                    # The settle wait ran after admission's last deadline and
                    # disconnect check: do not allocate for a request nobody
                    # is waiting for. Memory that stayed over budget has
                    # already raised above; an expired or disconnected request
                    # does not hide it.
                    await assert_still_wanted()
            embeddings = await asyncio.to_thread(_encode, texts, memory_shape)
            guard_phase = "post"
            if _memory_envelope is not None:
                _log_transient_overshoot(
                    await asyncio.to_thread(
                        _memory_envelope.assert_within_budget,
                        req.max_model_mem_mb,
                    ),
                    guard_phase,
                    memory_shape,
                )
    except AdmissionError as error:
        raise HTTPException(
            error.status_code,
            detail={"code": error.code, "message": str(error)},
        ) from error
    except MemoryBudgetExceeded as error:
        log.critical(
            "Embedding memory envelope tripped: observed=%d delta=%d budget=%d; "
            "context=%s; exiting sidecar",
            error.observed_bytes,
            error.footprint_delta_bytes,
            error.budget_bytes,
            json.dumps(
                {
                    **memory_shape,
                    "phase": guard_phase,
                    "mlx_active_memory_bytes": error.mlx_active_memory_bytes,
                    "mlx_cache_memory_bytes": error.mlx_cache_memory_bytes,
                    "os_footprint_bytes": error.os_footprint_bytes,
                    "baseline_os_footprint_bytes": error.baseline_os_footprint_bytes,
                    "first_observed_bytes": error.first_observed_bytes,
                    "settle_ms": error.settle_ms,
                },
                separators=(",", ":"),
            ),
        )
        _schedule_resource_exit()
        raise HTTPException(
            503,
            detail={"code": "memory_budget_exceeded", "message": str(error)},
        ) from error
    except MemoryMetricUnavailable as error:
        log.critical("Embedding OS-footprint guard failed: %s; exiting sidecar", error)
        _schedule_resource_exit()
        raise HTTPException(
            503,
            detail={"code": "memory_metric_unavailable", "message": str(error)},
        ) from error

    elapsed_ms = time.time() * 1000 - start_ms
    _request_count += 1
    _last_embed_ms = elapsed_ms
    log.info(
        "Embedded %d text(s) in %.0fms (dim=%d)", len(texts), elapsed_ms, embed_dim
    )

    data = []
    for i, emb in enumerate(embeddings):
        data.append(
            {
                "object": "embedding",
                "index": i,
                "embedding": emb.tolist(),
            }
        )

    return EmbedResponse(
        admission={
            "queued_ms": queued_ns / 1_000_000, "admitted_ms": admitted_ns / 1_000_000,
            "chars": memory_shape["encode_chars_total"], "instance": _encoder_instance,
        } if queued_ns is not None and admitted_ns is not None else None,
        data=data,
        model=model_name,
        usage={
            "prompt_tokens": sum(len(t) for t in texts),
            "total_tokens": sum(len(t) for t in texts),
        },
        generation_id=_generation_id,
        representation_fingerprint=_representation_fingerprint,
        dim=embed_dim,
    )


@app.get("/health")
async def health():
    admission_health = _admission.snapshot() if _admission is not None else {}
    memory_health = (
        await asyncio.to_thread(_memory_envelope.snapshot, True)
        if _memory_envelope is not None
        else {
            "memory_metric_scope": "process_max_rss_only",
            "max_model_mem_mb": MAX_MODEL_MEM_MB,
            "memory_budget_exceeded": False,
        }
    )
    return {
        "status": (
            "degraded"
            if memory_health.get("memory_budget_exceeded")
            or (
                memory_health.get("os_footprint_required")
                and not memory_health.get("os_footprint_available")
            )
            else ("ok" if model_loaded else "loading")
        ),
        "model": model_name or "none",
        "backend": _backend,
        "index_yield_admission_clock": 1,
        "encoder_instance": _encoder_instance,
        "device": f"onnx-{_onnx_device}"
        if _use_fastembed
        else ("mlx" if not _use_fallback else (_fallback_device or "unknown")),
        "dim": embed_dim,
        "generation_id": _generation_id,
        "representation_fingerprint": _representation_fingerprint,
        "request_count": _request_count,
        "last_request_ms": round(_last_embed_ms, 2)
        if _last_embed_ms is not None
        else None,
        "max_rss_bytes": _process_max_rss_bytes(),
        "max_rss_metric_scope": "process_peak_rss_not_os_footprint",
        "uptime_seconds": round(time.time() - _started_at, 1),
        "fallback_allowed": _allow_sentence_transformers_fallback(),
        **admission_health,
        **memory_health,
    }


def _log_transient_overshoot(
    overshoot: TransientOvershoot | None, phase: str, memory_shape: dict
) -> None:
    """Record a reading that was over budget and came back under it in the window.

    The sidecar keeps serving. The line carries the same sample and request
    shape as the fatal one, so the reading leaves evidence either way.
    """
    if overshoot is None:
        return
    log.warning(
        "Embedding memory reading settled: first_observed=%d settled_observed=%d "
        "budget=%d settle_ms=%d; context=%s",
        overshoot.first.observed_bytes,
        overshoot.settled.observed_bytes,
        overshoot.budget_bytes,
        overshoot.settle_ms,
        json.dumps(
            {
                **memory_shape,
                "phase": phase,
                "mlx_active_memory_bytes": overshoot.first.mlx_active_memory_bytes,
                "mlx_cache_memory_bytes": overshoot.first.mlx_cache_memory_bytes,
                "os_footprint_bytes": overshoot.first.os_footprint_bytes,
                "baseline_os_footprint_bytes": overshoot.baseline_os_footprint_bytes,
            },
            separators=(",", ":"),
        ),
    )


def _schedule_resource_exit() -> None:
    """Hard-exit only this disposable sidecar after returning a fail-open 503."""

    global _resource_exit_scheduled
    if _resource_exit_scheduled:
        return
    _resource_exit_scheduled = True
    asyncio.get_running_loop().call_later(0.05, os._exit, 70)


# ─── Encoding ─────────────────────────────────────────────────────


def _encode(
    texts: List[str], memory_shape: dict[str, int | None] | None = None
) -> np.ndarray:
    """Encode texts to normalized embeddings with MRL truncation."""
    if _use_fastembed:
        return _encode_fastembed(texts)
    if _use_fallback:
        return _encode_fallback(texts)
    return _encode_mlx(texts, memory_shape)


def _encode_mlx(
    texts: List[str], memory_shape: dict[str, int | None] | None = None
) -> np.ndarray:
    """MLX-native encoding using mlx-embeddings library."""
    from mlx_embeddings.utils import generate

    # mlx-embeddings generate() may return an mlx array, or a BaseModelOutput
    # wrapper containing text_embeds / last_hidden_state (#586).
    output = generate(mlx_model, mlx_tokenizer, texts, **(
        {"max_length": _representation_recipe["tokenLimit"]} if _representation_recipe else {}
    ))
    if memory_shape is not None:
        # Read shape metadata only. Do not retain hidden tensors or tokenize/eval
        # a second time just to diagnose a guard failure.
        token_shape = getattr(getattr(output, "last_hidden_state", None), "shape", ())
        if isinstance(token_shape, tuple) and len(token_shape) == 3 and all(
            isinstance(dim, int) for dim in token_shape[:2]
        ):
            memory_shape["token_batch"] = token_shape[0]
            memory_shape["padded_token_width"] = token_shape[1]

    # Unwrap BaseModelOutput if present (check value, not just attribute)
    if hasattr(output, "text_embeds") and output.text_embeds is not None:
        output = output.text_embeds
    elif hasattr(output, "last_hidden_state") and output.last_hidden_state is not None:
        output = output.last_hidden_state

    # Convert to numpy
    if hasattr(output, "numpy"):
        raw = np.array(output)
    elif hasattr(output, "tolist"):
        raw = np.array(output.tolist())
    else:
        raw = np.array(output)

    # Pool 3D last_hidden_state (batch × seq × hidden) → 2D (batch × hidden)
    if raw.ndim == 3:
        if _representation_recipe:
            raise ValueError('Pinned representation requires last-token text_embeds')
        raw = raw.mean(axis=1)
    if _representation_recipe and (raw.ndim != 2 or raw.shape[1] != _representation_recipe['nativeDim']):
        raise ValueError('Pinned representation native dimension mismatch')

    # MRL truncation to target dim
    truncated = raw[:, :embed_dim]
    # L2 normalize after truncation
    norms = np.linalg.norm(truncated, axis=1, keepdims=True)
    norms = np.where(norms > 0, norms, 1.0)
    return truncated / norms


def _encode_fastembed(texts: List[str]) -> np.ndarray:
    """Lightweight ONNX Runtime encoding via fastembed."""
    raw = np.array(list(_fe_model.embed(texts)))
    truncated = raw[:, :embed_dim]
    norms = np.linalg.norm(truncated, axis=1, keepdims=True)
    norms = np.where(norms > 0, norms, 1.0)
    return truncated / norms


def _encode_fallback(texts: List[str]) -> np.ndarray:
    """Heavy fallback: sentence-transformers + MPS/CUDA/CPU."""
    assert _st_model is not None
    raw = _st_model.encode(texts, normalize_embeddings=False, show_progress_bar=False)
    truncated = raw[:, :embed_dim]
    norms = np.linalg.norm(truncated, axis=1, keepdims=True)
    norms = np.where(norms > 0, norms, 1.0)
    return truncated / norms


# ─── Startup ──────────────────────────────────────────────────────


def main():
    global mlx_model, mlx_tokenizer, model_name, embed_dim, model_loaded
    global _use_fallback, _st_model, _backend, _fallback_device
    global _admission, _memory_envelope
    global _generation_id, _representation_recipe, _representation_fingerprint, MAX_MODEL_MEM_MB, MAX_TEXT_LENGTH

    parser = argparse.ArgumentParser(description="Clowder AI Embedding Server (MLX GPU)")
    parser.add_argument(
        "--model",
        required=True,
        help="Model repo ID — required, no fallback default. The backend spawn caller "
        "(routes/services.ts resolveSelectedModel) must always pass this; we rejected "
        "the previous mlx-community default because it picked the wrong model on "
        "non-mac platforms when EMBED_MODEL was unset.",
    )
    parser.add_argument(
        "--port", type=int, default=int(os.environ.get("EMBED_PORT", "9880"))
    )
    parser.add_argument(
        "--dim", type=int, default=int(os.environ.get("EMBED_DIM", "768"))
    )
    parser.add_argument('--generation', choices=['g0', 'g1'], default=os.environ.get('EMBED_GENERATION'))
    parser.add_argument('--max-model-mem-mb', type=int)
    args = parser.parse_args()
    deployment = read_deployment()
    _generation_id = args.generation or deployment['activeId']
    selected = deployment['generations'][_generation_id]
    _representation_recipe = selected['recipe']
    limit = args.max_model_mem_mb if args.max_model_mem_mb is not None else selected['runtime']['maxModelMemMb']
    if not isinstance(limit, int) or limit <= 0 or selected['runtime']['cacheMb'] != 0:
        parser.error('Generation requires a validated positive memory limit and cache0')
    MAX_MODEL_MEM_MB = limit
    if _representation_recipe:
        if args.model != _representation_recipe['modelId']:
            parser.error('Model does not match generation recipe')
        args.dim = _representation_recipe['dim']
        MAX_TEXT_LENGTH = _representation_recipe['textCharacterLimit']

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s"
    )

    def handle_sigterm(signum, frame):
        log.info("Received SIGTERM, shutting down...")
        sys.exit(0)

    signal.signal(signal.SIGTERM, handle_sigterm)

    model_name = args.model
    embed_dim = args.dim
    _admission = EmbeddingAdmissionController(
        max_queue_depth=MAX_QUEUE_DEPTH,
        default_timeout_ms=DEFAULT_REQUEST_TIMEOUT_MS,
        max_timeout_ms=MAX_REQUEST_TIMEOUT_MS,
    )

    log.info("=== Clowder AI Embedding Server ===")
    log.info("Model: %s | Dim: %d | Port: %d", model_name, embed_dim, args.port)

    # Try MLX-native first, then fastembed. On Apple Silicon, do not silently
    # fall back to sentence-transformers: its MPS path can exhaust unified memory.
    start = time.time()

    def _try_mlx() -> bool:
        """Try MLX-native load + test embedding. Returns True on success."""
        global mlx_model, mlx_tokenizer, _backend, model_loaded, _memory_envelope, _representation_fingerprint
        try:
            import mlx.core as mx
            from mlx_embeddings.utils import load as mlx_load

            _memory_envelope = MlxMemoryEnvelope(
                max_model_mem_mb=MAX_MODEL_MEM_MB,
                mlx=mx,
            )
            _memory_envelope.configure_before_model_load()
            log.info("Loading model via mlx-embeddings (MLX GPU)...")
            model_path = model_name
            if _representation_recipe:
                import mlx_embeddings
                from huggingface_hub import snapshot_download
                snapshot = Path(snapshot_download(repo_id=model_name, revision=_representation_recipe['modelRevision'], local_files_only=True))
                _representation_fingerprint = verify_model_artifacts(_representation_recipe, snapshot, Path(mlx_embeddings.__file__).parent)
                model_path = str(snapshot)
            mlx_model, mlx_tokenizer = mlx_load(model_path)
            # Smoke test: actually run one embedding to catch tokenizer bugs
            log.info("Running MLX smoke test...")
            _encode_mlx(["test"])
            mx.clear_cache()
            _memory_envelope.capture_baseline()
            _backend = "mlx-embeddings"
            model_loaded = True
            log.info(
                "MLX model loaded + verified in %.1fs! Device: Apple Silicon GPU (Metal), memory budget=%d MiB",
                time.time() - start,
                MAX_MODEL_MEM_MB,
            )
            return True
        except ImportError:
            log.warning("mlx-embeddings not installed")
            return False
        except Exception as e:
            log.warning(
                "MLX load/inference failed (%s), falling back to sentence-transformers",
                e,
            )
            mlx_model = None
            mlx_tokenizer = None
            _memory_envelope = None
            return False

    def _try_fastembed() -> bool:
        """Lightweight ONNX backend via fastembed (no torch needed)."""
        global \
            _use_fastembed, \
            _fe_model, \
            _onnx_device, \
            _backend, \
            model_loaded, \
            model_name, \
            embed_dim
        try:
            from fastembed import TextEmbedding
        except ImportError:
            log.warning("fastembed not installed")
            return False
        # fastembed has a hardcoded whitelist (verified via fastembed 0.8
        # TextEmbedding.list_supported_models()). jinaai/jina-embeddings-v2-base-zh
        # is in the catalog (768 dim, bilingual zh+en, ~640MB).
        # If the configured model is MLX (mac) or another non-whitelisted name,
        # fall back to jina-zh.
        fe_name = (
            model_name
            if not model_name.startswith("mlx-community/")
            else "jinaai/jina-embeddings-v2-base-zh"
        )
        providers = None
        device_label = "CPU"
        try:
            import onnxruntime as ort

            avail = ort.get_available_providers()
            if "CUDAExecutionProvider" in avail:
                providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
                device_label = "CUDA GPU"
                _onnx_device = "gpu"
        except ImportError:
            pass
        try:
            log.info("Loading via fastembed (ONNX %s): %s ...", device_label, fe_name)
            fe_kwargs: dict = {"model_name": fe_name}
            if providers:
                fe_kwargs["providers"] = providers
            _fe_model = TextEmbedding(**fe_kwargs)
            test_out = np.array(list(_fe_model.embed(["test"])))
            native_dim = test_out.shape[1]
            if native_dim < embed_dim:
                embed_dim = native_dim
                log.info("Adjusted embed_dim to model native: %d", native_dim)
            _use_fastembed = True
            _backend = "fastembed-onnx"
            model_name = fe_name
            model_loaded = True
            log.info(
                "fastembed loaded in %.1fs (dim=%d, ONNX %s)",
                time.time() - start,
                embed_dim,
                device_label,
            )
            return True
        except Exception as e:
            log.warning("fastembed failed (%s), trying next backend", e)
            return False

    def _try_sentence_transformers() -> bool:
        """Heavy fallback: sentence-transformers + MPS/CUDA/CPU (needs torch)."""
        global \
            _use_fallback, \
            _st_model, \
            _backend, \
            model_loaded, \
            model_name, \
            _fallback_device
        _use_fallback = True
        _backend = "sentence-transformers"
        try:
            import torch
            from sentence_transformers import SentenceTransformer
        except ImportError:
            log.error("Fallback deps missing: pip install sentence-transformers torch")
            return False
        try:
            fallback_model = (
                model_name.replace("mlx-community/", "")
                .replace("-4bit-DWQ", "")
                .replace("-4bit", "")
            )
            if "Qwen3-Embedding" in fallback_model:
                fallback_model = "Qwen/" + fallback_model
            explicit_device = os.environ.get("EMBED_ST_DEVICE", "").strip()
            if explicit_device:
                device = explicit_device
            elif torch.cuda.is_available():
                device = "cuda"
            elif (
                not _is_apple_silicon()
                and hasattr(torch.backends, "mps")
                and torch.backends.mps.is_available()
            ):
                device = "mps"
            else:
                device = "cpu"
            log.info("Loading model via sentence-transformers (device: %s)...", device)
            # Override attn_implementation: some HF models (e.g. older
            # jinaai/jina-embeddings-v2-*) have `attn_implementation="torch"`
            # baked into their config.json — newer transformers (>=4.46)
            # rejects that string and only accepts eager/sdpa/flash_*. Pass
            # 'eager' explicitly so SentenceTransformer forwards it to
            # from_pretrained() and shadows the broken config value.
            _st_model = SentenceTransformer(
                fallback_model,
                device=device,
                model_kwargs={"attn_implementation": "eager"},
            )
            _fallback_device = device
            model_name = fallback_model
            model_loaded = True
            log.info(
                "Fallback model loaded in %.1fs! (device: %s)",
                time.time() - start,
                device,
            )
            return True
        except Exception:
            log.exception("Failed to load fallback model")
            return False

    if not _try_mlx():
        if _representation_recipe:
            log.error('Pinned generation cannot change backend or fall back after identity failure')
            sys.exit(1)
        if not _try_fastembed():
            if not _allow_sentence_transformers_fallback():
                log.error(
                    "SentenceTransformer fallback disabled on Apple Silicon; "
                    "fix MLX dependencies or set EMBED_ALLOW_ST_FALLBACK=1 to opt in"
                )
                sys.exit(1)
            if not _try_sentence_transformers():
                log.error("All backends failed, exiting")
                sys.exit(1)

    log.info("API: http://localhost:%d/v1/embeddings", args.port)
    log.info("Health: http://localhost:%d/health", args.port)

    uvicorn.run(app, host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
