"""Spectrogram rendering (matplotlib, Agg)."""
from __future__ import annotations

from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
from scipy import signal  # noqa: E402

from soundlib import SR, mono  # noqa: E402


def spec_ax(ax, x: np.ndarray, title: str, sr: int = SR, fmax: float = 16000) -> None:
    m = mono(x)
    nper = 2048 if len(m) > 4 * sr else 1024 if len(m) > sr else 512
    if len(m) < 4 * nper:
        m = np.pad(m, (0, 4 * nper - len(m)))
    f, t, S = signal.spectrogram(m, sr, nperseg=nper, noverlap=nper * 3 // 4, window="hann")
    S = 10 * np.log10(S + 1e-12)
    vmax = S.max()
    ax.pcolormesh(t, f, S, shading="auto", vmin=vmax - 80, vmax=vmax, cmap="magma")
    ax.set_ylim(0, fmax)
    ax.set_title(title, fontsize=8, loc="left")
    ax.tick_params(labelsize=6)
    ax.set_yticks([0, 2000, 4000, 8000, 12000, 16000][: 1 + int(fmax // 4000) + 1])


def spectrogram_png(x: np.ndarray, out: Path, title: str, sr: int = SR) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    fig, axes = plt.subplots(2, 1, figsize=(8, 3.6), gridspec_kw={"height_ratios": [1, 3]}, sharex=True)
    m = mono(x)
    t = np.arange(len(m)) / sr
    step = max(1, len(m) // 4000)
    axes[0].plot(t[::step], m[::step], lw=0.4, color="#335")
    axes[0].set_ylim(-1, 1)
    axes[0].tick_params(labelsize=6)
    spec_ax(axes[1], x, "", sr)
    axes[0].set_title(title, fontsize=8, loc="left")
    axes[1].set_xlabel("s", fontsize=7)
    fig.tight_layout()
    fig.savefig(out, dpi=110)
    plt.close(fig)


def contact_sheet(items: list[tuple[str, np.ndarray]], out: Path, cols: int = 3, sr: int = SR) -> None:
    rows = (len(items) + cols - 1) // cols
    fig, axes = plt.subplots(rows, cols, figsize=(5 * cols, 1.9 * rows), squeeze=False)
    for ax in axes.flat[len(items):]:
        ax.axis("off")
    for ax, (title, x) in zip(axes.flat, items):
        spec_ax(ax, x, title, sr)
    fig.tight_layout()
    out.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out, dpi=80)
    plt.close(fig)
