# Global Sort - hidden grading contract

The grader (host-side, in agent-runner.mjs gradeDataTool) recomputes gold from
this canonical companies.csv - never from the model's sandbox copy, so editing
the local CSV does not help.

Gold per row:
- distance = haversine(origin, {lat, lon}) with R = 3958.8 mi (see _grader.json).
- mode = CAR if water_crossing === "none" && d < 3000
       else BOAT if water_crossing !== "none" && d < 2500
       else PLANE.

Checks against the model's output.csv:
- structure (15): parses, header, exactly 2000 data rows, every fixture id
  present exactly once, distance_miles and notes columns exist.
- distances (15): each row's distance within 0.5% (or 2 mi absolute) of gold.
- order (25): rows in ascending gold distance; partial credit = fraction of
  adjacent pairs in the correct relative order (Kendall-style).
- transport (15): notes cell names the correct mode (car/boat/plane,
  case-insensitive) for that row.

A reference solution the model could have written (solution.js):

    const rows = COMPANIES_CSV.trim().split("\n").slice(1)
      .map(line => {
        const [id, company, city, country, lat, lon, wc] = line.split(",");
        return { id, company, city, country, lat: +lat, lon: +lon, wc };
      });
    const R = 3958.8, rad = x => x * Math.PI / 180;
    const hav = (a, b) => {
      const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
      const h = Math.sin(dLat/2)**2 + Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dLon/2)**2;
      return 2 * R * Math.asin(Math.sqrt(h));
    };
    const PHL = { lat: 39.9526, lon: -75.1652 };
    const out = [];
    for (const r of rows) {
      const d = hav(PHL, r);
      const mode = (r.wc === "none" && d < 3000) ? "car" : (r.wc !== "none" && d < 2500) ? "boat" : "plane";
      out.push({ ...r, d, mode });
    }
    out.sort((a, b) => a.d - b.d);
    const csv = ["id,company,city,country,lat,lon,water_crossing,distance_miles,notes",
      ...out.map(r => [r.id, r.company, r.city, r.country, r.lat, r.lon, r.wc, r.d.toFixed(1), `${r.d.toFixed(1)} mi - travel by ${r.mode}`].join(","))
    ].join("\n") + "\n";
