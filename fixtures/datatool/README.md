# Global Sort - travel-distance dataset

`companies.csv` lists 2,000 fictional companies around the world:

    id,company,city,country,lat,lon,water_crossing

Your job is described in the task prompt. Summary:

- Produce `output.csv` with all 2,000 companies ordered by great-circle
  distance from Philadelphia, PA (lat 39.9526, lon -75.1652), closest first.
- Add `distance_miles` (haversine, Earth radius 3958.8 mi, one decimal).
- Add `notes` with the mileage and the travel mode:
  - CAR when `water_crossing` is `none` AND distance < 3000 mi.
  - BOAT when `water_crossing` is not `none` AND distance < 2500 mi.
  - PLANE in every other case.

You have a `run_code` tool that executes `solution.js` safely. Inside your
program the CSV text is available as the global string `COMPANIES_CSV`, and you
write files by assigning text to the `out` object, e.g. `out["output.csv"] = csv`.
