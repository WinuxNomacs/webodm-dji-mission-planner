"""
Waypoint routes of the mission planner: missions/waypoints.py, their import from Pilot 2
(missions/kmz_import.py) and the plugin's API for them (api.py).
"""
import json
import re
from unittest import mock

from django.contrib.auth.models import User
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client, SimpleTestCase
import numpy as np

from ..missions import terrain, waypoints
from ..missions.kmz_import import KmzImportError, read_kmz_route
from ..missions.wpml import ExportError
from .. import routes
from app.plugins import disable_plugin, enable_plugin
from app.tests.classes import BootTestCase
from .test_mission_kmz_import import files, sample
from .test_mission_planner_plugin import terrain_info
from .test_mission_planning import LAT0, LON0
from .test_mission_terrain import geotiff

API = "/api/plugins/mission_planner/"
from .. import api as mission_planner_api
NOW = 1700000000


def square(n=4, step=0.0005):
    """n points around a square near (LAT0, LON0)"""
    corners = [(0, 0), (0, 1), (1, 1), (1, 0)]
    # To 9 decimals, as an imported point is kept
    return [{"lat": round(LAT0 + corners[i % 4][0] * step, 9), "lon": round(LON0 + corners[i % 4][1] * step, 9)}
            for i in range(n)]


def body(**over):
    b = {"route_type": "waypoint", "model": "m4t", "name": "luxodm-waypoints", "cameras": ["visable", "ir"],
         "points": square(), "height": 60, "height_mode": "alt", "speed": 5, "turn_mode": "stop",
         "rth_height": 100, "takeoff_security_height": 20}
    b.update(over)
    return b


def route(**over):
    return mission_planner_api.parse_waypoint_settings(body(**over))


def wpml_values(data, tag, name="wpmz/waylines.wpml"):
    return re.findall(r"<wpml:%s>([^<]*)</wpml:%s>" % (tag, tag), files(data)[name].decode())


class TestWaypointSettings(SimpleTestCase):
    def test_a_route_needs_at_least_2_points_and_has_no_upper_limit(self):
        with self.assertRaisesRegex(ExportError, "at least 2 points"):
            route(points=square(1))
        self.assertEqual(len(route(points=square(500)).points), 500)

    def test_a_point_with_settings_the_planner_does_not_know_is_refused(self):
        points = square()
        points[1]["focus"] = 24
        with self.assertRaisesRegex(ExportError, "Point 2 has unknown settings: focus"):
            route(points=points)

    def test_the_hover_and_the_gimbal_pitch_of_a_point_are_kept_within_their_limits(self):
        points = square()
        points[2]["hover"] = 901
        with self.assertRaisesRegex(ExportError, "hover at point 3"):
            route(points=points)
        points[2] = dict(square()[2], pitch=-91)
        with self.assertRaisesRegex(ExportError, "gimbal pitch of point 3"):
            route(points=points)

    def test_the_asl_mode_needs_both_ground_heights_at_the_takeoff_point(self):
        with self.assertRaisesRegex(ExportError, "ground height at the takeoff point"):
            route(height_mode="asl", height=300)
        with self.assertRaisesRegex(ExportError, "ellipsoidal ground height"):
            route(height_mode="asl", height=300, takeoff_ref_point=[LAT0, LON0, 210])
        with self.assertRaisesRegex(ExportError, "only applies to the ASL"):
            route(takeoff_ellipsoidal_height=176)

    def test_asl_heights_are_flown_with_the_takeoff_points_ellipsoid_offset(self):
        s = route(height_mode="asl", height=300, takeoff_ref_point=[LAT0, LON0, 210], takeoff_ellipsoidal_height=176)
        self.assertEqual(waypoints.execute_heights(s), [266.0] * 4)

    def test_agl_heights_add_the_ground_under_each_point_and_need_it_to_export(self):
        s = route(height_mode="agl")
        self.assertEqual(waypoints.execute_heights(s, strict=False), [60.0] * 4)
        with self.assertRaisesRegex(ExportError, "fetch the elevations first"):
            waypoints.build_kmz(s, now=NOW)
        s = route(height_mode="agl", points=[dict(p, ground=150 + i) for i, p in enumerate(square())])
        self.assertEqual(waypoints.execute_heights(s), [210.0, 211.0, 212.0, 213.0])
        self.assertEqual(wpml_values(waypoints.build_kmz(s, now=NOW), "executeHeight"), ["210", "211", "212", "213"])


class TestWaypointPlan(SimpleTestCase):
    def test_the_plan_counts_the_photos_the_hovers_and_the_time_at_each_stop(self):
        points = square()
        points[1].update(photo=True, hover=10)
        points[2].update(photo=True)
        stop, passing = route(points=points), route(points=points, turn_mode="pass")
        self.assertEqual(stop.points[1].hover, 10)
        p = waypoints.plan(stop)
        self.assertEqual(p.photos, 2)
        # 4 stops, and the hover at point 2
        self.assertAlmostEqual(p.duration, p.length / 5 + 4 * waypoints.POINT_TIME + 10)
        # Passing, only the ends and the points with actions take time
        q = waypoints.plan(passing)
        self.assertAlmostEqual(q.length, p.length)
        self.assertAlmostEqual(q.duration, p.duration)
        self.assertAlmostEqual(waypoints.plan(route(points=square(), turn_mode="pass")).duration,
                               p.length / 5 + 2 * waypoints.POINT_TIME)

    def test_a_passing_route_rounds_its_corners_by_a_third_of_the_shorter_leg_and_stops_at_its_ends(self):
        points = square(3)
        points[2]["lat"] += 0.0005          # a second leg twice as long as the first
        data = waypoints.build_kmz(route(points=points, turn_mode="pass"), now=NOW)
        damping = [float(v) for v in wpml_values(data, "waypointTurnDampingDist")]
        first = waypoints.legs(route(points=points), [60.0] * 3)[0]
        self.assertEqual(damping[0], 0)
        self.assertAlmostEqual(damping[1], first / 3, places=6)
        self.assertEqual(damping[2], 0)
        modes = wpml_values(data, "waypointTurnMode")
        self.assertEqual(modes, [waypoints.STOP, waypoints.TURN_MODES["pass"], waypoints.STOP])

    def test_the_gimbal_is_tilted_only_at_the_first_point_and_where_a_point_has_its_own_pitch(self):
        points = square()
        points[2]["pitch"] = -45
        data = waypoints.build_kmz(route(points=points, gimbal_pitch=-90), now=NOW)
        self.assertEqual(wpml_values(data, "gimbalPitchRotateAngle"), ["-90", "-45"])
        self.assertEqual(wpml_values(waypoints.build_kmz(route(), now=NOW), "gimbalPitchRotateAngle"), [])

    def test_the_warnings_say_how_the_height_is_measured_and_when_the_return_height_is_too_low(self):
        self.assertEqual(len(waypoints.mission_warnings(route())), 1)
        warnings = waypoints.mission_warnings(route(rth_height=65))
        self.assertIn("return height (65 m) is not well above the flight height (60 m)", warnings[1])
        self.assertIn("public elevation data", waypoints.mission_warnings(route(height_mode="agl"))[0])


class TestWaypointPilot2Samples(SimpleTestCase):
    def test_the_m4e_sample_imports_with_its_points_and_settings(self):
        model, settings, b = read_kmz_route(sample("m4e-test-waypoint.kmz"), "m4e-test-waypoint")
        self.assertEqual(model, "m4e")
        self.assertEqual((b["route_type"], b["height_mode"], b["turn_mode"], b["heading_mode"]),
                         ("waypoint", "asl", "pass", "manually"))
        self.assertEqual((settings["height"], settings["speed"], settings["lens_visible"], settings["lens_ir"]),
                         ("309", "5", "true", "false"))
        self.assertEqual(len(b["points"]), 7)
        self.assertEqual([p["heading"] is not None for p in b["points"]], [True] * 7)
        self.assertFalse(any(p["photo"] or p["hover"] or p["pitch"] is not None for p in b["points"]))

    def test_the_m4e_sample_plans_the_length_and_time_pilot_2_gives_it(self):
        _, _, b = read_kmz_route(sample("m4e-test-waypoint.kmz"), "m4e-test-waypoint")
        data = sample("m4e-test-waypoint.kmz")
        p = waypoints.plan(mission_planner_api.parse_waypoint_settings(b), strict=True)
        self.assertAlmostEqual(p.length, float(wpml_values(data, "distance")[0]), delta=0.5)
        self.assertAlmostEqual(p.duration, float(wpml_values(data, "duration")[0]), delta=2)

    def test_the_m4e_sample_is_flown_at_the_heights_pilot_2_writes(self):
        _, _, b = read_kmz_route(sample("m4e-test-waypoint.kmz"), "m4e-test-waypoint")
        theirs = [float(v) for v in wpml_values(sample("m4e-test-waypoint.kmz"), "executeHeight")]
        ours = waypoints.execute_heights(mission_planner_api.parse_waypoint_settings(b))
        for a, e in zip(ours, theirs):
            self.assertAlmostEqual(a, e, places=3)


POI = [round(LAT0 + 0.00025, 6), round(LON0 + 0.00025, 6)]


def poi_body(**over):
    return body(**dict(dict(heading_mode="towardPOI", poi=POI, gimbal_pitch=-45, turn_mode="curve"), **over))


def poi_reference():
    return read_kmz_route(sample("m4t-test-poi-waypoint.kmz"), "m4t-test-poi-waypoint")


def actions(data, name="wpmz/waylines.wpml"):
    """Each action group of the file: (trigger, start, end, its actions)"""
    groups = re.findall(r"<wpml:actionGroup>(.*?)</wpml:actionGroup>", files(data)[name].decode(), re.S)
    return [(re.search(r"<wpml:actionTriggerType>([^<]*)", g).group(1),
             int(re.search(r"<wpml:actionGroupStartIndex>([^<]*)", g).group(1)),
             int(re.search(r"<wpml:actionGroupEndIndex>([^<]*)", g).group(1)),
             re.findall(r"<wpml:actionActuatorFunc>([^<]*)", g)) for g in groups]


class TestPoiRoutes(SimpleTestCase):
    def test_a_toward_poi_route_needs_its_poi_and_cannot_turn_the_aircraft_at_a_point(self):
        with self.assertRaisesRegex(ExportError, "needs the POI's latitude and longitude"):
            route(heading_mode="towardPOI")
        points = square()
        points[2]["heading"] = 90
        with self.assertRaisesRegex(ExportError, r"cannot turn the aircraft at a point \(point 3\)"):
            route(heading_mode="towardPOI", poi=POI, points=points)
        self.assertIsNone(route(poi=POI).poi)

    def test_interval_photos_are_every_half_a_second_or_meter_to_900(self):
        for mode in ("distance", "time"):
            for bad in (0.4, 901, None):
                with self.subTest(mode=mode, interval=bad), self.assertRaisesRegex(ExportError, "photo interval"):
                    route(photo_interval_mode=mode, photo_interval=bad)
        with self.assertRaisesRegex(ExportError, "interval photo mode"):
            route(photo_interval_mode="every", photo_interval=2)

    def test_a_smooth_curve_takes_a_moment_at_each_point_it_flies_through(self):
        stop, passing, curve = (waypoints.plan(route(turn_mode=t)) for t in ("stop", "pass", "curve"))
        self.assertAlmostEqual(curve.length, passing.length)
        self.assertAlmostEqual(curve.duration, passing.duration + 2 * waypoints.CURVE_TIME)
        self.assertAlmostEqual(stop.duration, passing.duration + 2 * waypoints.POINT_TIME)

    def test_interval_photos_are_counted_from_the_first_point_over_the_length_or_the_time(self):
        p = waypoints.plan(route())
        by_distance = waypoints.plan(route(photo_interval_mode="distance", photo_interval=10))
        by_time = waypoints.plan(route(photo_interval_mode="time", photo_interval=2))
        self.assertEqual(by_distance.photos, int(p.length // 10) + 1)
        self.assertEqual(by_time.photos, int(p.duration // 2) + 1)

    def test_a_smooth_curve_flies_through_the_middle_points_on_a_curved_line(self):
        data = waypoints.build_kmz(route(turn_mode="curve"), now=NOW)
        self.assertEqual(wpml_values(data, "waypointTurnMode"),
                         [waypoints.STOP, waypoints.TURN_MODES["curve"], waypoints.TURN_MODES["curve"], waypoints.STOP])
        self.assertEqual(set(wpml_values(data, "useStraightLine")), {"0"})
        self.assertEqual(wpml_values(data, "globalUseStraightLine", "wpmz/template.kml"), ["0"])
        self.assertEqual(set(wpml_values(waypoints.build_kmz(route(turn_mode="pass"), now=NOW), "useStraightLine")), {"1"})

    def test_the_video_and_the_interval_photos_run_from_the_first_point_to_the_last(self):
        data = waypoints.build_kmz(route(video=True, photo_interval_mode="distance", photo_interval=5), now=NOW)
        self.assertEqual(actions(data), [("reachPoint", 0, 0, ["startRecord"]),
                                         ("multipleDistance", 0, 3, ["takePhoto"]),
                                         ("reachPoint", 3, 3, ["stopRecord"])])
        self.assertEqual(wpml_values(data, "actionTriggerParam"), ["5"])
        timed = waypoints.build_kmz(route(photo_interval_mode="time", photo_interval=2), now=NOW)
        self.assertEqual(actions(timed), [("multipleTiming", 0, 3, ["takePhoto"])])

    def test_a_toward_poi_route_holds_its_gimbal_and_eases_it_between_points(self):
        points = square()
        points[2]["pitch"] = -30
        data = waypoints.build_kmz(route(**dict(heading_mode="towardPOI", poi=POI, gimbal_pitch=-45, points=points)),
                                   now=NOW)
        self.assertEqual(wpml_values(data, "waypointHeadingMode"), ["towardPOI"] * 4)
        self.assertEqual(set(wpml_values(data, "waypointPoiPoint")), {"%.6f,%.6f,0.000000" % tuple(POI)})
        self.assertEqual(wpml_values(data, "gimbalPitchAngle", "wpmz/template.kml"), ["-45", "-45", "-30", "-30"])
        self.assertEqual(actions(data), [("reachPoint", 0, 0, ["gimbalRotate"])] +
                         [("betweenAdjacentPoints", i, i + 1, ["gimbalEvenlyRotate"]) for i in range(3)])
        self.assertEqual(wpml_values(data, "gimbalPitchRotateAngle"), ["-45", "-45", "-30", "-30"])
        self.assertIn("GPS", " ".join(waypoints.mission_warnings(route(heading_mode="towardPOI", poi=POI))))

    def test_stacked_loops_climb_on_the_spot_between_them_with_a_pitch_each(self):
        loop = square(5)
        points = [dict(p, height=h, pitch=pitch) for h, pitch in ((40, -20), (50, 0)) for p in loop]
        s = route(heading_mode="towardPOI", poi=POI, points=points)
        data = waypoints.build_kmz(s, now=NOW)
        self.assertEqual(wpml_values(data, "executeHeight"), ["40"] * 5 + ["50"] * 5)
        self.assertEqual(wpml_values(data, "gimbalPitchAngle", "wpmz/template.kml"), ["-20"] * 5 + ["0"] * 5)
        one_loop = waypoints.plan(route(heading_mode="towardPOI", poi=POI, points=[dict(p, height=40) for p in loop]))
        self.assertAlmostEqual(waypoints.plan(s).length, 2 * one_loop.length + 10)

    def test_the_pilot_2_poi_route_imports_with_its_poi_video_and_interval_photos(self):
        model, settings, b = poi_reference()
        self.assertEqual(model, "m4t")
        self.assertEqual((b["heading_mode"], b["turn_mode"], b["poi"], b["gimbal_pitch"], b["video"],
                          b["photo_interval_mode"], b["photo_interval"]),
                         ("towardPOI", "curve", [42.103394, -85.020373], -45, True, "time", 2))
        self.assertEqual((settings["video"], settings["photo_interval_mode"], settings["photo_interval"]),
                         ("true", "time", "2"))
        self.assertEqual(len(b["points"]), 8)

    def test_the_pilot_2_poi_route_plans_the_length_and_time_pilot_2_gives_it(self):
        data = sample("m4t-test-poi-waypoint.kmz")
        p = waypoints.plan(mission_planner_api.parse_waypoint_settings(poi_reference()[2]), strict=True)
        self.assertAlmostEqual(p.length, float(wpml_values(data, "distance")[0]), delta=0.5)
        self.assertAlmostEqual(p.duration, float(wpml_values(data, "duration")[0]), delta=0.5)

    def test_the_pilot_2_poi_route_exports_the_actions_and_the_gimbal_pilot_2_writes(self):
        theirs = sample("m4t-test-poi-waypoint.kmz")
        ours = waypoints.build_kmz(mission_planner_api.parse_waypoint_settings(poi_reference()[2]), now=NOW)
        for name in ("wpmz/template.kml", "wpmz/waylines.wpml"):
            with self.subTest(name):
                self.assertEqual(actions(ours, name), actions(theirs, name))
                for tag in ("waypointHeadingMode", "waypointPoiPoint", "waypointTurnMode", "useStraightLine",
                            "gimbalPitchAngle", "gimbalPitchRotateAngle", "gimbalRotateTime", "gimbalHeadingYawBase",
                            "actionTriggerParam", "fileSuffix", "payloadLensIndex", "positioningType"):
                    self.assertEqual(wpml_values(ours, tag, name), wpml_values(theirs, tag, name), tag)


def pano_points():
    points = square(3)
    points[1].update(pano=True)
    return points


def pano_params(data, name="wpmz/waylines.wpml"):
    """Each panoShot's parameters in the file"""
    out = []
    for a in re.findall(r"<wpml:action>(.*?)</wpml:action>", files(data)[name].decode(), re.S):
        if "<wpml:actionActuatorFunc>panoShot<" in a:
            out.append(dict(re.findall(r"<wpml:(\w+)>([^<]*)</wpml:\w+>", a.split("actionActuatorFuncParam>", 1)[1])))
    return out


class TestWaypointPano(SimpleTestCase):
    def test_the_users_samples_import_a_pano_at_its_point_on_its_camera(self):
        _, _, none = read_kmz_route(sample("m4t-wp-no-pano.kmz"), "x")
        self.assertEqual([p["pano"] for p in none["points"]], [False, False, False])
        for name, lens in (("m4t-wp-pano-wide.kmz", "wide"), ("m4t-wp-pano-zoom.kmz", "zoom")):
            _, _, b = read_kmz_route(sample(name), "x")
            self.assertEqual([(p["pano"], p["pano_lens"]) for p in b["points"]],
                             [(False, "wide"), (True, lens), (False, "wide")])
            self.assertEqual([p["zoom"] for p in b["points"]], [None] * 3)      # their zooms are all 1x
        other = rezip(sample("m4t-wp-pano-zoom.kmz"), lambda t: t.replace(
            "<wpml:payloadLensIndex>zoom</wpml:payloadLensIndex>", "<wpml:payloadLensIndex>ir</wpml:payloadLensIndex>"))
        with self.assertRaisesRegex(KmzImportError, "The pano at point 2 is taken with the ir camera"):
            read_kmz_route(other, "x")

    def test_a_pano_adds_the_50_or_210_seconds_the_samples_say_to_the_flight_time(self):
        # (the route itself the app gives 18.05 s, the planner 12.2 s: its estimate at 10 m/s, not the pano's)
        ours, theirs = [], []
        for name in ("m4t-wp-no-pano.kmz", "m4t-wp-pano-wide.kmz", "m4t-wp-pano-zoom.kmz"):
            _, _, b = read_kmz_route(sample(name), "x")
            ours.append(waypoints.plan(mission_planner_api.parse_waypoint_settings(b)).duration)
            theirs.append(float(wpml_values(sample(name), "duration")[0]))
        self.assertAlmostEqual(theirs[1] - theirs[0], 50.0, places=3)
        self.assertAlmostEqual(theirs[2] - theirs[0], 210.0, places=3)
        self.assertAlmostEqual(ours[1] - ours[0], waypoints.PANO_TIME["wide"], places=6)
        self.assertAlmostEqual(ours[2] - ours[0], waypoints.PANO_TIME["zoom"], places=6)
        self.assertEqual(waypoints.PANO_TIME, {"wide": 50.0, "zoom": 210.0})

    def test_a_pano_is_taken_after_the_aim_and_hover_with_the_samples_parameters(self):
        points = pano_points()
        points[1].update(heading=30, pitch=-20, hover=2)
        data = waypoints.build_kmz(route(points=points), now=NOW)
        for name in ("wpmz/template.kml", "wpmz/waylines.wpml"):
            point2 = [a for a in actions(data, name) if a[0] == "reachPoint" and a[1] == 1][0]
            self.assertEqual(point2[3], ["rotateYaw", "gimbalRotate", "hover", "panoShot"])
        theirs = pano_params(sample("m4t-wp-pano-wide.kmz"))[0]
        ours = pano_params(data)[0]
        self.assertEqual(list(ours), list(theirs))
        self.assertEqual({k: v for k, v in ours.items() if k != "actionUUID"},
                         {k: v for k, v in theirs.items() if k != "actionUUID"})
        self.assertRegex(ours["actionUUID"], r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        self.assertEqual(pano_params(data, "wpmz/template.kml")[0]["actionUUID"], ours["actionUUID"])

    def test_a_photo_after_a_pano_is_aimed_again_first(self):
        points = pano_points()
        points[1].update(heading=30, pitch=-20, photo=True)
        data = waypoints.build_kmz(route(points=points), now=NOW)
        point2 = [a for a in actions(data) if a[0] == "reachPoint" and a[1] == 1][0]
        self.assertEqual(point2[3], ["rotateYaw", "gimbalRotate", "panoShot", "rotateYaw", "gimbalRotate", "takePhoto"])
        self.assertEqual(wpml_values(data, "gimbalPitchRotateAngle")[-2:], ["-20", "-20"])

    def test_a_pano_without_a_photo_ends_its_point_as_flighthub_2_and_pilot_2_write_it(self):
        # their samples with a pano at a middle point aim nothing again after it (Pilot 2 does at a last point)
        for name in ("m4t-wp-pano-wide.kmz", "m4t-wp-pano-zoom.kmz"):
            point2 = [a for a in actions(sample(name)) if a[0] == "reachPoint" and a[1] == 1][0]
            self.assertEqual(point2[3][-1], "panoShot")
        data = waypoints.build_kmz(route(points=pano_points()), now=NOW)
        point2 = [a for a in actions(data) if a[0] == "reachPoint" and a[1] == 1][0]
        self.assertEqual(point2[3][-1], "panoShot")

    def test_a_pano_needs_stop_and_turn_except_at_the_ends(self):
        for turn in ("pass", "curve"):
            s = route(points=pano_points(), turn_mode=turn)
            waypoints.plan(s)       # it plans and saves
            with self.assertRaisesRegex(ExportError, r"A pano needs the aircraft to stop: choose Stop and turn at the "
                                                     r"points \(point 2\)"):
                waypoints.build_kmz(s, now=NOW)
        ends = square(3)
        ends[0].update(pano=True)
        ends[2].update(pano=True)
        waypoints.build_kmz(route(points=ends, turn_mode="pass"), now=NOW)

    def test_a_pano_is_on_or_off_and_counted_in_the_summary(self):
        points = pano_points()
        points[1]["pano"] = "yes"
        with self.assertRaisesRegex(ExportError, "The pano at point 2 must be on or off"):
            route(points=points)
        s = route(points=pano_points())
        self.assertEqual(mission_planner_api.waypoint_summary(waypoints.plan(s), s)["panos"], 1)

    def test_dji_fly_takes_no_pano(self):
        from ..missions import djifly
        s = route(points=pano_points(), model="mini4pro", cameras=["visable"])
        with self.assertRaisesRegex(ExportError, "DJI Fly missions cannot take a 360 pano"):
            djifly.check("waypoint", s)

    def test_a_pano_route_exports_and_imports_again_unchanged(self):
        TestWaypointRoundTrip.round_trip(self, body(points=pano_points()))
        _, _, b = read_kmz_route(sample("m4t-wp-pano-wide.kmz"), "x")
        b["points"] = [dict(p, ground=200.0 + i) for i, p in enumerate(b["points"])]     # AGL: the grounds fetched
        TestWaypointRoundTrip.round_trip(self, b)


def shot_points(*shots, n=3, at=1):
    """n points, these fixed-angle photos ((heading, pitch), ...) at point `at` (from 0)"""
    points = square(n)
    points[at]["shots"] = [{"heading": h, "pitch": p} for h, p in shots]
    return points


def action_params(data, func, name="wpmz/waylines.wpml"):
    """The parameters of each action `func` in the file, in order"""
    out = []
    for a in re.findall(r"<wpml:action>(.*?)</wpml:action>", files(data)[name].decode(), re.S):
        if "<wpml:actionActuatorFunc>%s<" % func in a:
            out.append(dict(re.findall(r"<wpml:(\w+)>([^<]*)</wpml:\w+>", a.split("actionActuatorFuncParam>", 1)[1])))
    return out


def rezip(data, change):
    """The KMZ with change(text) applied to both its files"""
    import io
    import zipfile
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, content in files(data).items():
            z.writestr(name, change(content.decode()) if name.endswith((".kml", ".wpml")) else content)
    return out.getvalue()


class TestWaypointShots(SimpleTestCase):
    def test_the_samples_fixed_angle_photos_are_imported_at_their_points(self):
        _, _, b = read_kmz_route(sample("TestWaypointRoute.kmz"), "x")
        self.assertEqual([p["shots"] for p in b["points"]], [[{"heading": -63.796, "pitch": -2.902, "zoom": None}], [], []])
        # FlightHub's sample, with its pano on the zoom camera
        _, _, b = read_kmz_route(sample("m4t-wp-fixed-angle.kmz"), "x")
        self.assertEqual([p["shots"] for p in b["points"]], [[], [], [{"heading": 0.619, "pitch": -12.974, "zoom": None}]])
        self.assertEqual(b["points"][1]["pano_lens"], "zoom")

    def test_a_fixed_angle_photo_at_another_focal_length_is_imported_with_its_zoom(self):
        data = waypoints.build_kmz(route(points=shot_points((10, -20))), now=NOW)
        zoomed = rezip(data, lambda t: t.replace("<wpml:focalLength>24</wpml:focalLength>",
                                                 "<wpml:focalLength>72</wpml:focalLength>"))
        _, _, b = read_kmz_route(zoomed, "x")
        self.assertEqual(b["points"][1]["shots"], [{"heading": 10, "pitch": -20, "zoom": 3.0}])

    def test_a_fixed_angle_photo_adds_no_time_as_flighthub_estimates(self):
        theirs = [float(wpml_values(sample(name), "duration")[0]) for name in ("m4t-wp-pano-zoom.kmz", "m4t-wp-fixed-angle.kmz")]
        self.assertAlmostEqual(theirs[0], theirs[1], places=6)
        photo = square(3)
        photo[2]["photo"] = True
        shots = [dict(p) for p in photo]
        shots[2]["shots"] = [{"heading": 0.619, "pitch": -12.974}]
        self.assertAlmostEqual(waypoints.plan(route(points=photo)).duration, waypoints.plan(route(points=shots)).duration)

    def test_a_fixed_angle_photo_has_the_parameters_pilot_2_and_flighthub_write(self):
        data = waypoints.build_kmz(route(points=shot_points((-63.796, -2.902), n=3, at=0)), now=NOW)
        for name in ("wpmz/template.kml", "wpmz/waylines.wpml"):
            with self.subTest(name):
                ours = action_params(data, "orientedShoot", name)[0]
                theirs = action_params(sample("TestWaypointRoute.kmz"), "orientedShoot", name)[0]
                self.assertEqual(list(ours), list(theirs))
                ids = ("actionUUID", "orientedFilePath")
                self.assertEqual({k: v for k, v in ours.items() if k not in ids}, {k: v for k, v in theirs.items() if k not in ids})
                for k in ids:
                    self.assertRegex(ours[k], r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
                self.assertNotEqual(ours["actionUUID"], ours["orientedFilePath"])
                self.assertIn("orientedFileMD5", files(data)[name].decode())
        # FlightHub's: the same values but the lenses, which it sets on the shot itself
        flighthub = action_params(sample("m4t-wp-fixed-angle.kmz"), "orientedShoot")[0]
        self.assertEqual((flighthub["focalLength"], flighthub["orientedCameraType"], flighthub["orientedFileSize"]), ("24", "89", "0"))
        # the same route gives the same ids; the M4E's camera type is its own
        self.assertEqual(data, waypoints.build_kmz(route(points=shot_points((-63.796, -2.902), n=3, at=0)), now=NOW))
        m4e = waypoints.build_kmz(route(points=shot_points((5, -5)), model="m4e", cameras=["visable"]), now=NOW)
        self.assertEqual((action_params(m4e, "orientedShoot")[0]["orientedCameraType"],
                          action_params(m4e, "orientedShoot")[0]["focalLength"]), ("88", "24"))

    def test_the_shots_come_after_the_pano_and_the_aircraft_is_aimed_again_after_them(self):
        points = shot_points((10, -20), (100, 0), n=4)
        points[1].update(heading=30, pitch=-45, photo=True, pano=True)
        points[2]["shots"] = [{"heading": -90, "pitch": -10}]
        data = waypoints.build_kmz(route(points=points, heading_mode="manually"), now=NOW)
        self.assertEqual(point_group(data, 1), ["rotateYaw", "gimbalRotate", "panoShot", "orientedShoot", "orientedShoot",
                                                "rotateYaw", "gimbalRotate", "takePhoto"])
        # point 3 sets no heading or pitch: aimed again at what it holds from point 2
        self.assertEqual(point_group(data, 2), ["orientedShoot", "rotateYaw", "gimbalRotate"])
        self.assertEqual(wpml_values(data, "aircraftHeading")[-2:], ["-90", "30"])
        self.assertEqual(wpml_values(data, "gimbalPitchRotateAngle")[-2:], ["-10", "-45"])
        # along the route the route turns the aircraft: only the gimbal
        along = waypoints.build_kmz(route(points=shot_points((10, -20)), gimbal_pitch=-60), now=NOW)
        self.assertEqual(point_group(along, 1), ["orientedShoot", "gimbalRotate"])

    def test_a_fixed_angle_photo_needs_a_heading_and_a_pitch_in_range(self):
        for shots, message in (("x", "must be a list"), ([{"heading": 1}], "needs a heading and a pitch"),
                               ([{"heading": "n", "pitch": 0}], "heading of fixed-angle photo 1 at point 2"),
                               ([{"heading": 0, "pitch": 0}, {"heading": 0, "pitch": -91}], "pitch of fixed-angle photo 2 at point 2"),
                               ([{"heading": 0, "pitch": 0}] * (waypoints.MAX_SHOTS + 1), "more than 50 fixed-angle photos")):
            points = square(3)
            points[1]["shots"] = shots
            with self.subTest(message), self.assertRaisesRegex(ExportError, message):
                route(points=points)
        self.assertEqual(route(points=shot_points((270, 35))).points[1].shots, (waypoints.Shot(-90.0, 35.0),))

    def test_a_fixed_angle_photo_needs_stop_and_turn_except_at_the_ends(self):
        s = route(points=shot_points((10, -20)), turn_mode="pass")
        waypoints.plan(s)
        with self.assertRaisesRegex(ExportError, r"^A fixed-angle photo needs the aircraft to stop: choose Stop and turn at "
                                                 r"the points \(point 2\)"):
            waypoints.build_kmz(s, now=NOW)
        both = shot_points((10, -20), n=4)
        both[2]["pano"] = True
        with self.assertRaisesRegex(ExportError, r"^A pano or a fixed-angle photo needs the aircraft to stop: .*\(points 2, 3\)"):
            waypoints.build_kmz(route(points=both, turn_mode="curve"), now=NOW)
        waypoints.build_kmz(route(points=shot_points((10, -20), at=2), turn_mode="pass"), now=NOW)

    def test_each_shot_is_a_photo_in_the_plan_and_counted_in_the_summary(self):
        points = shot_points((10, -20), (20, -20))
        points[1]["photo"] = True
        s = route(points=points)
        self.assertEqual(waypoints.plan(s).photos, 3)
        self.assertEqual(mission_planner_api.waypoint_summary(waypoints.plan(s), s)["shots"], 2)

    def test_dji_fly_takes_no_fixed_angle_photo(self):
        from ..missions import djifly
        s = route(points=shot_points((10, -20)), model="mini4pro", cameras=["visable"])
        with self.assertRaisesRegex(ExportError, "DJI Fly missions cannot take fixed-angle photos"):
            djifly.check("waypoint", s)

    def test_a_route_with_fixed_angle_photos_exports_and_imports_again_unchanged(self):
        points = shot_points((10, -20), (190.5, 12), n=4)
        points[1].update(heading=45, pitch=-30, photo=True)
        TestWaypointRoundTrip.round_trip(self, body(points=points, heading_mode="manually"))
        TestWaypointRoundTrip.round_trip(self, body(points=shot_points((10, -20)), gimbal_pitch=-60))


def video_points(*marks):
    """Four points with these video marks (None, "start" or "stop") from the first"""
    points = square(4)
    for p, mark in zip(points, marks):
        if mark:
            p["video"] = mark
    return points


def point_group(data, i, name="wpmz/waylines.wpml"):
    return [a for a in actions(data, name) if a[0] == "reachPoint" and a[1] == i and a[2] == i][-1][3]


def zoom_points(*zooms):
    """A point for each zoom (None: none of its own)"""
    points = square(len(zooms))
    for p, zoom in zip(points, zooms):
        p["zoom"] = zoom
    return points


def point_funcs(data, i, name="wpmz/waylines.wpml"):
    """The actions of point i's own group ([] for none)"""
    return next((a[3] for a in actions(data, name) if a[0] == "reachPoint" and a[1] == i == a[2]), [])


class TestWaypointZoom(SimpleTestCase):
    def test_a_zoom_is_written_where_a_point_changes_it_and_not_where_it_is_held(self):
        data = waypoints.build_kmz(route(points=zoom_points(None, 3, None, 3, 1)), now=NOW)
        for name in ("wpmz/template.kml", "wpmz/waylines.wpml"):
            with self.subTest(name):
                self.assertEqual([point_funcs(data, i, name) for i in range(5)],
                                 [[], ["zoom"], [], [], ["zoom"]])
                self.assertEqual(wpml_values(data, "focalLength", name), ["72", "24"])

    def test_a_zoom_has_the_parameters_the_samples_write_after_the_aim(self):
        points = zoom_points(2.5, None, None)
        points[0].update(heading=30, pitch=-20)
        data = waypoints.build_kmz(route(points=points, heading_mode="manually"), now=NOW)
        self.assertEqual(point_funcs(data, 0), ["rotateYaw", "gimbalRotate", "zoom"])
        ours = action_params(data, "zoom")[0]
        theirs = action_params(sample("m4t-wp-no-pano.kmz"), "zoom")[0]
        self.assertEqual(list(ours), list(theirs))
        self.assertEqual(ours, dict(theirs, focalLength="60"))

    def test_a_zoomed_fixed_angle_photo_zooms_back_to_what_the_point_holds(self):
        points = zoom_points(None, 2, None)
        points[1]["shots"] = [{"heading": 10, "pitch": -20, "zoom": 5}, {"heading": 20, "pitch": -20}]
        data = waypoints.build_kmz(route(points=points), now=NOW)
        self.assertEqual(point_funcs(data, 1), ["zoom", "orientedShoot", "orientedShoot", "zoom"])
        self.assertEqual(wpml_values(data, "focalLength"), ["48", "120", "48", "48"])
        # photos at the zoom the point holds: nothing to zoom back
        points[1]["shots"] = [{"heading": 10, "pitch": -20}]
        data = waypoints.build_kmz(route(points=points), now=NOW)
        self.assertEqual(point_funcs(data, 1), ["zoom", "orientedShoot"])
        # before any zoom is set, a zoomed photo zooms back to the wide camera
        data = waypoints.build_kmz(route(points=shot_points((10, -20))), now=NOW)
        self.assertEqual(point_funcs(data, 1), ["orientedShoot"])

    def test_a_zoom_pano_has_the_samples_parameters_and_adds_210_seconds(self):
        points = pano_points()
        points[1]["pano_lens"] = "zoom"
        s = route(points=points)
        data = waypoints.build_kmz(s, now=NOW)
        ours, theirs = pano_params(data)[0], pano_params(sample("m4t-wp-pano-zoom.kmz"))[0]
        self.assertEqual(list(ours), list(theirs))
        self.assertEqual(ours["payloadLensIndex"], "zoom")
        wide = waypoints.plan(route(points=pano_points())).duration
        self.assertAlmostEqual(waypoints.plan(s).duration - wide, 160.0)

    def test_a_zoom_is_kept_within_the_aircrafts_range(self):
        with self.assertRaisesRegex(ExportError, r"The zoom of point 2 must be between 1x and 112x \(the M4T zoom\)"):
            route(points=zoom_points(None, 113, None))
        with self.assertRaisesRegex(ExportError, "The zoom at point 2 must be 1x or more"):
            route(points=zoom_points(None, 0.5, None))
        shots = shot_points((0, 0))
        shots[1]["shots"][0]["zoom"] = 500
        with self.assertRaisesRegex(ExportError, "The zoom of fixed-angle photo 1 at point 2 must be between"):
            route(points=shots)
        self.assertEqual(route(points=zoom_points(None, 400, None), model="m350-h30", cameras=["visable"]).points[1].zoom, 400)

    def test_an_aircraft_without_a_zoom_camera_takes_no_zoom_nor_zoom_pano(self):
        with self.assertRaisesRegex(ExportError, "The Mavic 3M has no zoom camera: remove the zoom of point 2"):
            route(points=zoom_points(None, 2, None), model="m3m", cameras=["visable"])
        points = pano_points()
        points[1]["pano_lens"] = "zoom"
        with self.assertRaisesRegex(ExportError, "take the pano at point 2 with the wide camera"):
            route(points=points, model="m3m", cameras=["visable"])
        with self.assertRaisesRegex(ExportError, "DJI Fly missions cannot set the zoom from this planner"):
            route(points=zoom_points(None, 2, None), model="air3", cameras=["visable"])
        points[1]["pano_lens"] = "tele"
        with self.assertRaisesRegex(ExportError, "with the wide or the zoom camera"):
            route(points=points)

    def test_an_imported_zoom_is_kept_only_where_it_changes(self):
        data = waypoints.build_kmz(route(points=zoom_points(None, 3, None, 1)), now=NOW)
        _, _, b = read_kmz_route(data, "x")
        self.assertEqual([p["zoom"] for p in b["points"]], [None, 3.0, None, 1.0])
        # Pilot 2 writes the zoom at every point, all 24 mm (the wide camera) here: none kept
        _, _, b = read_kmz_route(sample("m4e-test-waypoint.kmz"), "x")
        self.assertEqual({p["zoom"] for p in b["points"]}, {None})
        # the same zoom again at the next point is the one held
        again = rezip(data, lambda t: t.replace("<wpml:focalLength>24</wpml:focalLength>", "<wpml:focalLength>72</wpml:focalLength>"))
        _, _, b = read_kmz_route(again, "x")
        self.assertEqual([p["zoom"] for p in b["points"]], [None, 3.0, None, None])

    def test_a_route_with_zooms_exports_and_imports_again_unchanged(self):
        points = zoom_points(None, 3, None, 1.5)
        points[1].update(pano=True, pano_lens="zoom", shots=[{"heading": 10, "pitch": -20, "zoom": 7}, {"heading": 30, "pitch": -10}])
        points[2]["shots"] = [{"heading": 0, "pitch": -45, "zoom": 1}]
        again = TestWaypointRoundTrip.round_trip(self, body(points=points))
        self.assertEqual([p["zoom"] for p in again["points"]], [None, 3.0, None, 1.5])
        self.assertEqual([[s["zoom"] for s in p["shots"]] for p in again["points"]], [[], [7.0, None], [1.0], []])


class TestWaypointVideo(SimpleTestCase):
    def test_starts_and_stops_alternate(self):
        with self.assertRaisesRegex(ExportError, "Point 3 starts a video that is already recording"):
            route(points=video_points(None, "start", "start"))
        with self.assertRaisesRegex(ExportError, "Point 2 stops a video that is not recording"):
            route(points=video_points(None, "stop"))
        with self.assertRaisesRegex(ExportError, "Point 4 starts a video at the last point: nothing would be recorded"):
            route(points=video_points(None, None, None, "start"))
        points = video_points(None, "go")
        with self.assertRaisesRegex(ExportError, "The video at point 2 must be Start, Stop or none"):
            route(points=points)
        with self.assertRaisesRegex(ExportError, r"The video is recorded from the first point to the last: a point "
                                                 r"cannot start or stop one too \(point 2\)"):
            route(points=video_points(None, "start"), video=True)

    def test_a_start_and_a_stop_are_written_after_the_points_aim(self):
        points = video_points(None, "start", "stop")
        points[1].update(heading=30, pitch=-20, photo=True)
        data = waypoints.build_kmz(route(points=points), now=NOW)
        self.assertEqual(point_group(data, 1), ["rotateYaw", "gimbalRotate", "startRecord", "takePhoto"])
        self.assertEqual(point_group(data, 2), ["stopRecord"])
        self.assertEqual(point_group(data, 1, "wpmz/template.kml"), ["rotateYaw", "gimbalRotate", "startRecord", "takePhoto"])
        start = re.search(r"startRecord</wpml:actionActuatorFunc>\s*<wpml:actionActuatorFuncParam>(.*?)</wpml:actionActuatorFuncParam>",
                          files(data)["wpmz/waylines.wpml"].decode(), re.S).group(1)
        self.assertEqual(re.findall(r"<wpml:(\w+)>([^<]*)", start),
                         [("payloadPositionIndex", "0"), ("useGlobalPayloadLensIndex", "1"), ("payloadLensIndex", "visable,ir")])

    def test_a_video_never_stopped_is_stopped_at_the_last_point(self):
        data = waypoints.build_kmz(route(points=video_points(None, "start")), now=NOW)
        self.assertEqual(point_group(data, 3), ["stopRecord"])
        s = route(points=video_points(None, "start"))
        self.assertEqual(waypoints.video_segments(s), [(1, 3)])

    def test_a_point_that_starts_or_stops_a_video_takes_the_time_of_a_stop(self):
        plain = waypoints.plan(route(points=square(4), turn_mode="pass")).duration
        video = waypoints.plan(route(points=video_points(None, "start", "stop"), turn_mode="pass")).duration
        self.assertAlmostEqual(video - plain, 2 * waypoints.POINT_TIME, places=6)

    def test_a_pano_while_recording_is_warned_about(self):
        points = video_points(None, "start", None, "stop")
        points[2]["pano"] = True
        warnings = waypoints.mission_warnings(route(points=points))
        self.assertIn("A pano at point 3 is taken while recording: the video may pause for it", warnings)
        points[2]["pano"] = False
        points[3]["pano"] = True        # the stop comes first at its point
        self.assertFalse([w for w in waypoints.mission_warnings(route(points=points)) if "pano" in w])

    def test_a_pano_during_the_routes_video_is_warned_about(self):
        points = video_points(None, None, None, None)
        points[1]["pano"] = True
        warnings = waypoints.mission_warnings(route(points=points, video=True))
        self.assertIn("A pano at point 2 is taken while recording: the video may pause for it", warnings)

    def test_dji_fly_records_no_video_at_points(self):
        from ..missions import djifly
        s = route(points=video_points(None, "start", "stop"), model="mini4pro", cameras=["visable"])
        with self.assertRaisesRegex(ExportError, "DJI Fly ignores video"):
            djifly.check("waypoint", s)

    def test_pilot_2s_repeated_starts_import_as_the_routes_video(self):
        _, settings, b = read_kmz_route(sample("m4t-test-waypoint.kmz"), "x")
        self.assertEqual((b["video"], settings["video"]), (True, "true"))
        self.assertFalse(any(p.get("video") for p in b["points"]))

    def test_starts_and_stops_at_points_export_and_import_again_unchanged(self):
        for marks in ((None, "start", "stop"), (None, "start"), ("start", "stop", "start", "stop"), ("start", None, "stop")):
            with self.subTest(marks=marks):
                again = TestWaypointRoundTrip.round_trip(self, body(points=video_points(*marks)))
                self.assertFalse(again["video"])
        # first to last: read back as the route's video, which then exports and imports unchanged
        data = waypoints.build_kmz(route(points=video_points("start", None, None, "stop")), now=NOW)
        _, _, again = read_kmz_route(data, "x")
        self.assertTrue(again["video"])
        self.assertFalse(any(p.get("video") for p in again["points"]))
        TestWaypointRoundTrip.round_trip(self, again)


class TestWaypointRoundTrip(SimpleTestCase):
    def round_trip(self, b):
        data = waypoints.build_kmz(mission_planner_api.parse_waypoint_settings(b), now=NOW)
        model, _, again = read_kmz_route(data, "luxodm-waypoints")
        self.assertEqual(model, b["model"])
        # The ground heights are not in the file: an imported AGL route fetches them again
        for p, original in zip(again["points"], b["points"]):
            p["ground"] = original.get("ground")
        self.assertEqual(files(waypoints.build_kmz(mission_planner_api.parse_waypoint_settings(again), now=NOW)),
                         files(data))
        return again

    def test_every_model_height_mode_and_turn_mode_exports_the_same_file_again(self):
        points = square()
        points[1].update(heading=45, pitch=-30, photo=True, hover=5, height=70)
        points[3].update(photo=True)
        for model, cameras in (("m4t", ["visable", "ir"]), ("m4t", ["visable"]), ("m4e", ["visable"])):
            for mode in ("alt", "asl", "agl"):
                for turn in ("stop", "pass"):
                    b = body(model=model, cameras=cameras, height_mode=mode, turn_mode=turn, gimbal_pitch=-90,
                             points=[dict(p) for p in points], heading_mode="manually" if turn == "pass" else "followWayline")
                    if mode == "asl":
                        b.update(height=300, takeoff_ref_point=[LAT0, LON0, 210], takeoff_ellipsoidal_height=176)
                        b["points"][1]["height"] = 310
                    if mode == "agl":
                        b["points"] = [dict(p, ground=150.5 + i) for i, p in enumerate(b["points"])]
                    with self.subTest(model=model, mode=mode, turn=turn):
                        again = self.round_trip(b)
                        self.assertEqual(again["points"][1]["photo"], True)
                        self.assertEqual(again["points"][1]["hover"], 5)

    def test_poi_curve_video_and_interval_routes_export_the_same_file_again(self):
        for turn in ("stop", "pass", "curve"):
            for interval in ((None, None), ("distance", 7.5), ("time", 2)):
                for b in (poi_body(turn_mode=turn), body(turn_mode=turn)):
                    b.update(video=True, photo_interval_mode=interval[0], photo_interval=interval[1])
                    with self.subTest(heading=b.get("heading_mode"), turn=turn, interval=interval[0]):
                        again = self.round_trip(b)
                        self.assertEqual((again["video"], again["photo_interval_mode"], again["poi"]),
                                         (True, interval[0], b.get("poi")))

    def test_the_pilot_2_poi_route_exports_and_imports_again_unchanged(self):
        self.round_trip(poi_reference()[2])

    def test_the_m4e_sample_exports_and_imports_again_unchanged(self):
        _, _, b = read_kmz_route(sample("m4e-test-waypoint.kmz"), "m4e-test-waypoint")
        self.round_trip(b)


class TestWaypointApi(BootTestCase):
    def setUp(self):
        super().setUp()
        disable_plugin("mission_planner")
        enable_plugin("mission_planner")
        self.client = Client()
        self.client.login(username="testuser", password="test1234")
        self.user = User.objects.get(username="testuser")
        self.other = User.objects.get(username="testuser2")

    def tearDown(self):
        for route in routes.all():
            route.delete()          # with its terrain folder
        disable_plugin("mission_planner")

    def post(self, path, data):
        return self.client.post(API + path, json.dumps(data), content_type="application/json")

    def test_the_plan_of_a_waypoint_route_has_its_summary_line_and_numbered_points(self):
        res = self.post("plan", body(height_mode="agl"))
        self.assertEqual(res.status_code, 200, res.content[:300])
        data = res.json()
        self.assertEqual((data["summary"]["points"], data["summary"]["photos"], data["summary"]["speed"]), (4, 0, 5))
        self.assertGreater(data["summary"]["length"], 100)
        self.assertEqual(len(data["lines"]["features"]), 1)
        self.assertEqual([f["properties"]["number"] for f in data["waypoints"]["features"]], [1, 2, 3, 4])

    def test_a_waypoint_route_exports_once_it_has_every_ground_height(self):
        res = self.post("export", body(height_mode="agl"))
        self.assertEqual(res.status_code, 400)
        self.assertIn("fetch the elevations first", res.json()["error"])
        res = self.post("export", body(points=[dict(p, ground=150) for p in square()], height_mode="agl"))
        self.assertEqual(res.status_code, 200, res.content[:300])
        self.assertEqual(res["Content-Disposition"], 'attachment; filename="luxodm-waypoints.kmz"')
        self.assertIn("wpmz/waylines.wpml", files(res.content))

    def test_malformed_values_are_refused_with_a_message_not_a_server_error(self):
        square_points = square()
        for bad in ({"model": [1]}, {"height_mode": []}, {"turn_mode": {}}, {"takeoff_mode": ["safe"]},
                    {"photo_interval_mode": [], "photo_interval": 5},
                    {"points": [{"lon": square_points[0]["lon"]}] + square_points[1:]}):
            with self.subTest(bad=bad):
                for path in ("plan", "export"):
                    res = self.post(path, body(**bad))
                    self.assertEqual(res.status_code, 400, (path, res.content[:200]))
                    self.assertIn("error", res.json())

    def test_an_unknown_route_type_is_refused(self):
        res = self.post("plan", body(route_type="mapping3d"))
        self.assertEqual(res.status_code, 400)
        self.assertIn("route_type", res.json()["error"])

    def test_a_pilot_2_waypoint_mission_is_imported_as_a_waypoint_route(self):
        res = self.client.post(API + "routes/import", {"file": SimpleUploadedFile("Tower.kmz", sample("m4e-test-waypoint.kmz"))})
        self.assertEqual(res.status_code, 201, res.content[:300])
        data = res.json()
        saved = routes.get(data["id"])
        self.assertEqual((saved.owner, saved.name, saved.route_type, saved.model), (self.user, "Tower", "waypoint", "m4e"))
        self.assertEqual(data["summary"]["points"], 7)

    def test_a_copy_of_a_waypoint_route_for_another_model_keeps_its_height(self):
        source = routes.create(owner=self.user, name="Tower", route_type="waypoint", model="m4t",
                                      settings={"height": "60", "lens_visible": "true", "lens_ir": "true"})
        res = self.post("routes/%d/copy" % source.id, {"model": "m4e"})
        self.assertEqual(res.status_code, 201, res.content[:300])
        data = res.json()
        self.assertEqual((data["route_type"], data["model"]), ("waypoint", "m4e"))
        self.assertEqual(data["settings"], {"height": "60", "lens_visible": "true", "lens_ir": "false"})

    def point_elevations(self, route_id, points):
        return self.post("routes/%d/point-elevations" % route_id, {"points": points, "terrain_source": "cop30"})

    def test_the_ground_under_each_point_is_the_cell_of_the_fetched_terrain_it_falls_in(self):
        mine = routes.create(owner=self.user, name="Tower", route_type="waypoint")
        # Heights rising 1 m a cell from west to east, from 200 m, around (LAT0, LON0)
        tif = geotiff(np.tile(200.0 + np.arange(72), (72, 1)), west=LON0 - 0.01, north=LAT0 + 0.01)
        points = [[LAT0, LON0 - 0.01 + 10.5 / 3600], [LAT0, LON0 - 0.01 + 3.5 / 3600]]
        with mock.patch.object(terrain, "fetch_terrain", return_value=(tif, terrain_info())) as fetch:
            res = self.point_elevations(mine.id, points)
            self.assertEqual(res.status_code, 200, res.content[:300])
            self.assertEqual(res.json(), {"elevations": [210, 203]})
            self.assertEqual(fetch.call_args[0][0], [(p[1], p[0]) for p in points])
            mine.refresh_from_db()
            self.assertEqual(mine.terrain_info["dataset"], "COP30")

            # The route's terrain answers the next points it covers, without a fetch
            res = self.point_elevations(mine.id, [[LAT0, LON0 - 0.01 + 20.5 / 3600]])
            self.assertEqual(res.json(), {"elevations": [220]})
            self.assertEqual(fetch.call_count, 1)

            # and is fetched again for a point outside it
            self.point_elevations(mine.id, [[LAT0 + 0.05, LON0]])
            self.assertEqual(fetch.call_count, 2)

    def test_point_elevations_are_refused_for_bad_points_other_routes_and_terrain_errors(self):
        mine = routes.create(owner=self.user, name="Tower", route_type="waypoint")
        area = routes.create(owner=self.user, name="Roof", route_type="area")
        theirs = routes.create(owner=self.other, name="Theirs", route_type="waypoint")
        with mock.patch.object(terrain, "fetch_terrain") as fetch:
            for points in ([], [[45]], [[95, 7]], [["45", 7]], "45,7"):
                with self.subTest(points=points[:2]):
                    self.assertEqual(self.point_elevations(mine.id, points).status_code, 400)
            self.assertEqual(self.point_elevations(area.id, [[45, 7]]).status_code, 404)
            self.assertEqual(self.point_elevations(theirs.id, [[45, 7]]).status_code, 404)
            fetch.assert_not_called()
        too_large = terrain.TerrainError("The route is too large to fetch its terrain: 12.0 by 0.4 km, at most 10 km on a side")
        with mock.patch.object(terrain, "fetch_terrain", side_effect=too_large):
            res = self.point_elevations(mine.id, [[45, 7], [45, 7.15]])
        self.assertEqual(res.status_code, 502)
        self.assertEqual(res.json(), {"error": str(too_large)})
        mine.refresh_from_db()
        self.assertFalse(mine.terrain)
