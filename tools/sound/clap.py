"""CLAP text-audio similarity (LAION CLAP via transformers). Model + revision pinned; licence Apache-2.0.
https://huggingface.co/laion/larger_clap_general
"""
from __future__ import annotations

import os

import numpy as np

os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("TRANSFORMERS_NO_ADVISORY_WARNINGS", "1")

MODEL_ID = "laion/larger_clap_general"
REVISION = "ada0c23a36c4e8582805bb38fec3905903f18b41"
CLAP_SR = 48_000
WIN = 10.0  # model input window (s)

# Generic labels used for sanity checks (speech / music contamination) and raw-material analysis.
SPEECH = ["a person talking", "people speaking in a conversation", "a man speaking", "a woman speaking"]
MUSIC = ["music playing", "a song with instruments", "a melody played on an instrument"]
TRAFFIC = ["cars and traffic on a road", "an engine running", "an airplane flying overhead"]


class Clap:
    def __init__(self, device: str | None = None):
        import torch
        from transformers import ClapModel, ClapProcessor

        self.torch = torch
        self.device = device or ("mps" if torch.backends.mps.is_available() else "cpu")
        self.model = ClapModel.from_pretrained(MODEL_ID, revision=REVISION).to(self.device).eval()
        self.proc = ClapProcessor.from_pretrained(MODEL_ID, revision=REVISION)
        self._tcache: dict[str, np.ndarray] = {}

    def text(self, prompts: list[str]) -> np.ndarray:
        todo = [p for p in prompts if p not in self._tcache]
        if todo:
            inp = self.proc(text=todo, return_tensors="pt", padding=True).to(self.device)
            with self.torch.no_grad():
                e = self.model.get_text_features(**inp)
            e = self.torch.nn.functional.normalize(e, dim=-1).cpu().numpy()
            self._tcache.update(zip(todo, e))
        return np.stack([self._tcache[p] for p in prompts])

    def audio_windows(self, x: np.ndarray, hop: float | None = None) -> np.ndarray:
        """Embed mono 48 kHz audio in WIN-second windows (last window zero-padded). Returns (n_windows, d)."""
        if x.ndim == 2:
            x = x.mean(axis=1)
        w = int(WIN * CLAP_SR)
        h = int((hop or WIN) * CLAP_SR)
        chunks = [x[i:i + w] for i in range(0, max(1, len(x) - w + h), h)] or [x]
        chunks = [c for c in chunks if len(c) > 0.3 * CLAP_SR] or [x]
        embs = []
        for i in range(0, len(chunks), 8):
            inp = self.proc(audios=[c.astype(np.float32) for c in chunks[i:i + 8]], sampling_rate=CLAP_SR,
                            return_tensors="pt", padding=True).to(self.device)
            with self.torch.no_grad():
                e = self.model.get_audio_features(**inp)
            embs.append(self.torch.nn.functional.normalize(e, dim=-1).cpu().numpy())
        return np.concatenate(embs)

    def audio(self, x: np.ndarray) -> np.ndarray:
        e = self.audio_windows(x).mean(axis=0)
        return e / np.linalg.norm(e)

    def score(self, x: np.ndarray, prompts: list[str]) -> float:
        """Mean cosine similarity between the clip and the cue's prompts."""
        return float((self.text(prompts) @ self.audio(x)).mean())

    def zero_shot(self, x: np.ndarray, labels: list[str]) -> dict[str, float]:
        """Softmax over labels (CLAP logit scale 100); returns label -> prob for the whole clip."""
        s = self.text(labels) @ self.audio(x) * 100
        p = np.exp(s - s.max())
        p /= p.sum()
        return dict(zip(labels, p.round(3).tolist()))
