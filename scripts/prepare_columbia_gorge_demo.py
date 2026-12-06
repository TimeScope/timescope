#!/usr/bin/env python3
"""Build the offline Bonneville workspace from NOAA AIS and USGS rasters.

Requires NumPy, Pillow, a built TimeScope CLI, and zstandard for raw AIS. See docs/COLUMBIA-GORGE-DEMO.md.
"""
import argparse
from collections import defaultdict
import csv
import io
from datetime import datetime, timedelta, timezone
import json
import math
from pathlib import Path
import struct
import subprocess
from xml.sax.saxutils import escape
import zipfile

import numpy as np
from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
BOUNDS = [-122.005, 45.6061111111, -121.8891666667, 45.6802777778]
GLOBE_HEIGHT_METERS = 600
START = datetime(2024, 6, 3, tzinfo=timezone.utc)
DAYS = [(START + timedelta(days=i)).date().isoformat() for i in range(8)]
TYPES = {'31': 'Towing', '37': 'Recreation', '51': 'Patrol', '52': 'Tug',
         '60': 'Passenger', '66': 'Passenger', '70': 'Cargo'}
COLORS = {'Towing': '#ffd06a', 'Recreation': '#f5aade', 'Patrol': '#a7a4ff',
          'Tug': '#80d6aa', 'Passenger': '#65d6ff', 'Cargo': '#fda08d'}
SOURCES = [
    dict(title='Nationwide Automatic Identification System 2024', creator='U.S. Coast Guard, NOAA Office for Coastal Management and BOEM',
         source_url='https://www.fisheries.noaa.gov/inport/item/73064', license='CC0 1.0',
         license_url='https://creativecommons.org/publicdomain/zero/1.0/',
         changes='Eight UTC days clipped to Bonneville. Tracks split after 20 minutes between fixes; timestamps and source positions retained. Speed over ground in knots. Not for navigation.'),
    dict(title='National Agriculture Imagery Program aerial photography', creator='USDA NAIP / USGS The National Map',
         source_url='https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer',
         license='U.S. public domain', license_url='https://www.usgs.gov/faqs/what-are-terms-uselicensing-map-services-and-data-national-map',
         changes='Natural-color mosaic reprojected to WGS84 and cropped to the Bonneville study area.'),
    dict(title='3D Elevation Program bare-earth elevation', creator='USGS The National Map / NOAA NGS / NGA',
         source_url='https://www.usgs.gov/3d-elevation-program/about-3dep-products-services',
         license='U.S. public domain', license_url='https://www.usgs.gov/faqs/what-are-terms-uselicensing-map-services-and-data-national-map',
         changes='Cropped and resampled to 0.5 arcsecond posts. NAVD88 + GEOID18 − EGM96, with metre rounding for local DTED.'),
]


def clipped_rows(directory, day):
    clip = directory / f'ais-{day}-gorge.csv'
    if clip.is_file():
        with clip.open(newline='') as file:
            yield from csv.DictReader(file)
        return

    import zstandard

    path = directory / f'ais-{day}.csv.zst'
    with path.open('rb') as file, zstandard.ZstdDecompressor().stream_reader(file) as reader:
        stream = io.BufferedReader(reader)
        headers = next(csv.reader([stream.readline().decode()]))
        lat, lon = headers.index('latitude'), headers.index('longitude')
        for source_row, line in enumerate(stream, 2):
            if b',45.6' not in line or b',-12' not in line:
                continue
            fields = line.split(b',', max(lat, lon) + 1)
            if (BOUNDS[0] <= float(fields[lon]) <= BOUNDS[2]
                    and BOUNDS[1] <= float(fields[lat]) <= BOUNDS[3]):
                row = dict(zip(headers, next(csv.reader([line.decode()]))))
                yield {**row, 'original_row': str(source_row)}


def events_from_clips(directory):
    by_vessel = defaultdict(list)
    for day in DAYS:
        for row in clipped_rows(directory, day):
            time = datetime.fromisoformat(row['base_date_time']).replace(tzinfo=timezone.utc)
            lat, lon = float(row['latitude']), float(row['longitude'])
            if time.date().isoformat() != day or not (BOUNDS[0] <= lon <= BOUNDS[2] and BOUNDS[1] <= lat <= BOUNDS[3]):
                raise ValueError(f'AIS fix outside expected date or area: {row}')
            by_vessel[row['mmsi']].append((time, row))
    events = []
    colors = {}
    for mmsi, records in sorted(by_vessel.items()):
        previous = None
        segment = 0
        name = next((row['vessel_name'] for _, row in records if row['vessel_name']), mmsi)
        for time, row in sorted(records, key=lambda pair: pair[0]):
            if previous is None or time - previous > timedelta(minutes=20):
                segment += 1
            previous = time
            category = TYPES.get(row['vessel_type'], 'Other')
            entity = f'{name} · {mmsi} / {segment}'
            colors[entity] = COLORS.get(category, '#ffffff')
            # Keep the original time, vessel identity and all published AIS fields in the inspector.
            source_row = int(row.pop('original_row'))
            row['archive_date_utc'] = time.date().isoformat()
            row['value_unit'] = 'kn'
            row['value_description'] = 'AIS speed over ground'
            events.append(dict(entity=entity, time=time.timestamp(), lat=float(row['latitude']),
                               lon=float(row['longitude']), label=name, category=category,
                               value=float(row['sog']) if row['sog'] else None,
                               attrs=row, source='NOAA AIS · Bonneville', source_row=source_row))
    events.sort(key=lambda event: (event['time'], event['entity'], event['source_row']))
    if (not events or events[-1]['time'] - events[0]['time'] < 7 * 86400
            or len({int(e['time']) // 86400 for e in events}) != len(DAYS)):
        raise ValueError('AIS coverage must include all eight dates and span at least seven full days')
    for index, event in enumerate(events, 1):
        event.update(id=index, related_to='', tags=[], note='')
    return events, colors


def bilinear(samples, x, y):
    x = np.clip(x, 0, samples.shape[1] - 1)
    y = np.clip(y, 0, samples.shape[0] - 1)
    x0, y0 = x.astype(int), y.astype(int)
    x1 = np.minimum(x0 + 1, samples.shape[1] - 1)
    y1 = np.minimum(y0 + 1, samples.shape[0] - 1)
    a, b = x - x0, y - y0
    return ((1 - a) * samples[y0, x0] + a * samples[y0, x1]) * (1 - b) + (
        (1 - a) * samples[y1, x0] + a * samples[y1, x1]) * b


def dms(value, positive, negative):
    seconds = round(abs(value) * 3600)
    degrees, seconds = divmod(seconds, 3600)
    minutes, seconds = divmod(seconds, 60)
    return f'{degrees:03d}{minutes:02d}{seconds:02d}{positive if value >= 0 else negative}'.encode()


def prepare_terrain(directory, output):
    # The source boundaries are pixel edges and the DTED samples are grid posts.
    west, south, east, north = np.round(np.array(BOUNDS) * 3600) / 3600
    step = 0.5 / 3600
    width = round((east - west) / step) + 1
    height = round((north - south) / step) + 1
    x = (west + np.arange(width) * step)[None, :]
    y = (south + np.arange(height) * step)[:, None]
    with Image.open(directory / 'bonneville-dem.tif') as image:
        source = np.asarray(image)
        dx, dy, _ = image.tag_v2[33550]
        _, _, _, left, top, _ = image.tag_v2[33922]
        if image.mode != 'F' or (left, top) != (BOUNDS[0], BOUNDS[3]):
            raise ValueError('Unexpected 3DEP float raster registration')
    with (directory / 'geoid18.bin').open('rb') as file:
        sy, sx, gy, gx, rows, cols, kind = struct.unpack('<ddddiii', file.read(44))
        if (rows, cols, kind) != (2041, 4201, 1):
            raise ValueError('Expected GEOID18 CONUS little-endian grid')
        geoid18 = np.fromfile(file, dtype='<f4').reshape(rows, cols)
    egm96 = np.fromfile(ROOT / 'frontend/src/assets/egm96-15-cm.bin', dtype='<i2').reshape(721, 1440)
    elevations = (bilinear(source, (x-left)/dx-0.5, (top-y)/dy-0.5)
                  + bilinear(geoid18, (x % 360 - sx)/gx, (y-sy)/gy)
                  - bilinear(egm96, (x+180)*4, (y+90)*4)/100)
    if not np.isfinite(elevations).all() or not 0 < elevations.min() < elevations.max() < 2000:
        raise ValueError('Unexpected 3DEP elevations in the Bonneville crop')
    header = bytearray(b' '*3428)
    header[:4] = b'UHL1'
    header[4:12], header[12:20] = dms(west, 'E', 'W'), dms(south, 'N', 'S')
    header[20:28] = b'00050005'
    header[47:55] = f'{width:04d}{height:04d}'.encode()
    header[80:83], header[728:731] = b'DSI', b'ACC'
    header[221:229] = b'MSLWGS84'
    values = np.rint(elevations).astype('>u2')
    with output.open('wb') as file:
        file.write(header)
        for column in range(width):
            record = b'\xaa' + column.to_bytes(3, 'big') + struct.pack('>HH', column, 0)
            record += values[:, column].tobytes()
            file.write(record + struct.pack('>I', sum(record)))


def prepare_imagery(directory, output):
    west, south, east, north = BOUNDS
    label = escape('Bonneville aerial imagery · USDA NAIP / USGS')
    overlay = f'''<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><GroundOverlay>
<name>{label}</name><Icon><href>bonneville-naip.jpg</href></Icon>
<LatLonBox><north>{north}</north><south>{south}</south><east>{east}</east><west>{west}</west></LatLonBox>
</GroundOverlay></Document></kml>'''
    with Image.open(directory / 'bonneville-naip.jpg') as photo:
        if photo.size != (3900, 2500) or photo.format != 'JPEG':
            raise ValueError('Expected the full WGS84 Bonneville orthophoto crop')
    with zipfile.ZipFile(output, 'w') as package:
        package.writestr('doc.kml', overlay)
        package.write(directory / 'bonneville-naip.jpg', 'bonneville-naip.jpg')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('inputs', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--cli', type=Path, required=True)
    parser.add_argument('--archive', type=Path, help='also write the compressed in-app copy')
    args = parser.parse_args()
    directory = args.inputs.resolve()
    events, colors = events_from_clips(directory)
    # Camera captured in Columbus View, looking diagonally across the river.
    time_camera = dict(position=[-13570976., 5067520., 10523.],
                          direction=[-0.23349842552463962, 0.7637389365391907, -0.6018150231520484],
                          up=[-0.17595368424671778, 0.5755185688503082, 0.7986355100472928])
    time_scene = dict(renderer='cesium', mode='space-time', bounds=BOUNDS, time_height=1.55,
                 cesium_camera=time_camera,
                 entity_colors=colors, display=dict(mode='points', show_points=False,
                 point_scale=0.65, show_tracks=True, track_opacity=0.85,
                 show_trails=False, trail_gap_minutes=20))
    # Match TimeScope's Globe time-elevation base for the saved study bounds.
    west, south, east, north = BOUNDS
    metres_per_degree = 111319.4908
    width = (east - west) * metres_per_degree * math.cos(math.radians((south + north) / 2))
    height = (north - south) * metres_per_degree
    globe_base = min(max(100, width, height) * 0.12, 50000)
    # Globe opens looking east over Bonneville, 6.9 km from the camera target.
    globe_camera = dict(position=[-2369452.5474757114, -3790484.0248252116, 4540783.207329404],
                        direction=[0.8922538753483714, -0.037776085817864465, -0.4499510965272719],
                        up=[0.24658637180973492, -0.7940123748521344, 0.5556433296813567])
    globe_scene = {**time_scene, 'mode':'globe', 'cesium_camera':globe_camera, 'globe_time':True,
                   'globe_time_scale':GLOBE_HEIGHT_METERS / globe_base}
    camera = dict(yaw=-0.35, pitch=0.65, zoom=1., pan=[0., 0.], time_scale=1.)
    base = directory / 'events.timescope'
    terrain = directory / 'bonneville.dt2'
    imagery = directory / 'Bonneville aerial imagery (USDA NAIP).kmz'
    prepare_terrain(directory, terrain)
    prepare_imagery(directory, imagery)
    with zipfile.ZipFile(base, 'w', compression=zipfile.ZIP_DEFLATED) as project:
        project.writestr('manifest.json', json.dumps(dict(format='chronoscope.workspace', version=7,
                         scene=globe_scene, camera=camera, mode='SpaceTime', dataset=dict(
                         name='Columbia River Gorge · Bonneville vessel tracks', events=events),
                         filter={}, selected=[], views=[], groups=[], imports=[], provenance=SOURCES)))
    commands = [('terrain_load', {'path': str(terrain)}),
                ('preferences', {'preferences': dict(basemap='none', map_layers=[], terrain_builtin=False,
                 terrain_vertical_datum='egm96', terrain_exaggeration=1., reference_visible=True)}),
                ('gis_load', {'path': str(imagery)}),
                ('save_view', {'name':'Bonneville Globe · 600 m', 'scene':globe_scene}),
                ('save_view', {'name':'Eight days at Bonneville · Time', 'scene':time_scene}),
                ('save_view', {'name':'Bonneville aerial map', 'scene':{**time_scene, 'mode':'map',
                 'cesium_camera':None, 'display':{**time_scene['display'], 'show_points':True}}})]
    commands = ''.join(json.dumps(dict(id=i, command=cmd, args=parameters))+'\n'
                       for i, (cmd, parameters) in enumerate(commands, 1))
    result = subprocess.run([str(args.cli.resolve()), 'session', '--project', str(base),
                             '--data-dir', str(directory / 'authoring-profile'),
                             '--save', str(args.output.resolve()), '--json'],
                            input=commands, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stderr or result.stdout)
    for line in result.stdout.splitlines():
        reply = json.loads(line)
        if reply.get('error') or reply.get('ok') is False:
            raise RuntimeError(reply)
    if args.archive:
        with zipfile.ZipFile(args.archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            archive.write(args.output, 'workspace.timescope')
    print(f'{len(events):,} AIS fixes · {len({e["attrs"]["mmsi"] for e in events})} vessels · '
          f'{len(colors)} track segments · {args.output.stat().st_size:,} bytes')


if __name__ == '__main__':
    main()
