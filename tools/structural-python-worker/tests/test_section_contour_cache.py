import sqlite3
import sys
import math
import pytest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from section_contour_cache import exact_contour


def test_exact_signed_inputs_resolution_and_corrupt_receipt(tmp_path, monkeypatch):
    monkeypatch.setenv("RH_SECTION_CACHE_DIR", str(tmp_path))
    calls = []
    def solve(section, axial, points):
        def compute():
            calls.append((section, axial, points))
            return [10., 20., [axial] * (points + 1), [0.] * (points + 1)]
        return exact_contour(section, axial, points, compute)

    section = (25., 500., (300., 400.), (), ((40., 40., 200.),))
    assert solve(section, 15., 20) == solve(section, 15., 20)
    assert len(calls) == 1
    solve(section, -15., 20)
    solve(section, 15., 36)
    solve((*section[:-1], ((41., 40., 200.),)), 15., 20)
    assert len(calls) == 4
    with sqlite3.connect(tmp_path / "fiber-contours.sqlite3") as db:
        db.execute("UPDATE contours SET body='[]'")
    solve(section, 15., 20)
    assert len(calls) == 5


@pytest.mark.parametrize(("axial_kn", "points", "last_bar_x"), [(-50., 20, 260.), (220., 36, 251.)])
def test_cached_section_reproduces_every_signed_upstream_moment(axial_kn, points, last_bar_x, tmp_path, monkeypatch):
    from concreteproperties import ConcreteSection
    from worker_main import _build_section, _biaxial_contour

    bars = ((40., 40., 200.), (40., 410., 200.), (260., 40., 200.), (last_bar_x, 410., 200.))
    key = (30., 500., (300., 450.), (), bars)
    monkeypatch.setenv("RH_SECTION_CACHE_DIR", str(tmp_path))
    result = _biaxial_contour(key, axial_kn, points)
    _biaxial_contour.cache_clear()
    ux, uy, xs, ys = _biaxial_contour(key, axial_kn, points)
    assert [ux, uy, xs, ys] == list(result)

    section, _ = _build_section(*key)
    uncached = ConcreteSection.ultimate_normal_force_convergence.__get__(section)
    monkeypatch.setattr(section, "ultimate_normal_force_convergence", uncached)
    axial_n = axial_kn * 1000.
    ref_x = section.ultimate_bending_capacity(theta=0.0, n=axial_n)
    ref_y = section.ultimate_bending_capacity(theta=math.pi / 2, n=axial_n)
    reference = section.biaxial_bending_diagram(n=axial_n, n_points=points, progress_bar=False)
    rx, ry = reference.get_results_lists()
    expected = [abs(ref_x.m_x) / 1e6, abs(ref_y.m_y) / 1e6, *(v / 1e6 for v in rx + ry)]
    assert [float(got).hex() for got in [ux, uy, *xs, *ys]] == [float(want).hex() for want in expected]


def test_equilibrium_reuses_actions_only_at_exact_angle_and_depth(monkeypatch):
    from concreteproperties import ConcreteSection
    from concreteproperties.results import UltimateBendingResults
    from worker_main import _build_section

    key = (30., 500., (320., 430.), (), ((50., 50., 200.), (270., 380., 200.)))
    section, _ = _build_section(*key)
    original = ConcreteSection.ultimate_normal_force_convergence
    calls = []

    def track(self, d_n, n, ultimate_results):
        calls.append((d_n, ultimate_results.theta))
        return original(self, d_n, n, ultimate_results)

    monkeypatch.setattr(ConcreteSection, "ultimate_normal_force_convergence", track)
    first = UltimateBendingResults(default_units=section.default_units, theta=0.4)
    second = UltimateBendingResults(default_units=section.default_units, theta=0.4)
    reference = UltimateBendingResults(default_units=section.default_units, theta=0.4)
    section.ultimate_normal_force_convergence(101., 220000., first)
    residual = section.ultimate_normal_force_convergence(101., -10000.0000001, second)
    assert residual == original(section, 101., -10000.0000001, reference)
    assert second == reference == first
    assert calls == [(101., 0.4)]

    section.ultimate_normal_force_convergence(math.nextafter(101., math.inf), 220000., first)
    first.theta = math.nextafter(0.4, math.inf)
    section.ultimate_normal_force_convergence(101., 220000., first)
    assert calls == [(101., 0.4), (math.nextafter(101., math.inf), 0.4), (101., first.theta)]
