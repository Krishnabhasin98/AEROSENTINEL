# AEROSENTINEL deck: strict judge review

Reviewed as a Kritical Hacks 2026 judge. Every number on the slides was checked against the code. Three checks were re-run: the swarm benchmark (`frontend/src/swarm/engine.ts`, 10,000 drones, 180 s), pytest (30 passed), and the real-flight validation (`backend/app/ml/real_validation.py`).

The final submitted deck is [CodeArceus_KrishnaBhasin.pdf](CodeArceus_KrishnaBhasin.pdf) (13 slides). Slide numbers below refer to the earlier 22-slide draft that this review was written against.

## Real-world validation (new slide 9)

The biggest weakness was synthetic training data, so the same battery pipeline was tested on real flights.

- **Data:** Carnegie Mellon University package-delivery quadcopter dataset (DJI Matrice 100, wind sensor and battery logs). Rodrigues et al., *Scientific Data* 2021, doi:10.1184/R1/12683453, CC BY 4.0. 194 cruise flights were usable.
- **Method:** 5-fold cross-validation repeated 5 times. Every flight is predicted by a model that never saw it.

| On 194 real flights | ML | Old rule |
|---|---|---|
| Battery accuracy (R²) | 0.90 | −0.14 (distance alone) |
| Average error | 0.9 battery points | 4.1 points (distance alone) |
| Flights short of battery by more than 2 points | 3% (P90 budget) | 12% (distance × 1.2) |
| Spare battery kept per flight | +0.9 points | +4.0 points (distance × 1.2) |

Be ready to say these two limits out loud:

- This re-trains our pipeline on real flights. It tests the method, not the Delhi model.
- The flights were short (0.4–0.8 km). Speed, altitude and payload drove battery use, not distance.

The dataset is 41 MB and is not in the repo. `real_validation.py` explains how to download it and re-run the test.

## Scorecard (out of 10)

| Criterion | Before review | After fixes | Why |
|---|---|---|---|
| Problem and "why now" | 5 | 7 | There was no "why now" and no scale. Added Drone Rules 2021 and India's 2030 drone-hub goal. |
| Innovation | 8 | 8 | ML battery P90, live web data via TinyFish and a 10K swarm together is a strong combination. |
| Technical execution | 8 | 9 | It is real, running software, and the benchmark reproduces. Route planning is now real A* search (it was a fixed detour), and A* is now actually in the code, as slides 6, 10 and 11 say. |
| AI/ML depth | 6 | 8 | The models are real. Training data is synthetic, but the same pipeline is now validated on 194 real drone flights (R² 0.90; 12% → 3% flights short of battery). |
| Use of TinyFish | 6 | 8 | The old screenshot showed a static modal. It is now the live feed: 3/3 sites read in 3.1 s. |
| Honesty of claims | 4 | 8 | Several numbers were mislabelled or overclaimed (see below). |
| Business viability | 5 | 6 | Indicative prices and named competitors are added. Market size is still missing. |
| Presentation quality | 6 | 8 | Fixed typos, unreadable band text, fake background data and a wrapping title. |

## Mistakes found and fixed

### Credibility: judges would have caught these

1. **"42,450 drone conflicts in 3 minutes" was wrong.** In the code, 42,450 is the number of drone pairs closer than 50 m / 15 m at the 3-minute mark. It is a snapshot, not a 3-minute total. The deck now says "pairs too close at the 3-minute mark".
2. **"Swarm ON = zero conflicts" was an overclaim.** Over the full run, conflict events went from 13,038 to 165. That is 99% fewer, not zero. The deck now shows both numbers.
3. **The trade-off was hidden.** The swarm made 36% fewer deliveries in 3 minutes, because drones wait for safe slots. This is now stated on the swarm slide and answered in Q&A.
4. **The ML was presented as real-world accuracy.** It is trained on 60,000 synthetic, physics-informed flights. Slide 8 now says "simulated" and points to the real-flight check on slide 9. The impact slide (15), the closing slide (20) and the Q&A now use the real-flight number instead of the simulated "85% → 5%".
5. **"With no human in the loop" (flowchart) is a DGCA red flag.** It is now "a licensed operator supervises and can override".
6. **Slide 10 claimed technology the prototype does not use** (PostgreSQL, PostGIS, PyTorch). It now reads "BUILT: … SQLite · scikit-learn" and "PLANNED: PostGIS · PyTorch · YOLO". PostGIS is also removed from slide 6.
7. **Background images on slides 3, 10 and 16 showed fake dashboard data with Melbourne coordinates** (Lat -37.8, Lon 145.1) on Delhi slides. These are now washed out.
8. **The TinyFish slide background showed a wallet balance and the API-key field.** It is now washed out, and the screenshot is replaced with the real live feed and capture time.
9. **The problem-slide map was captioned as real airspace restriction,** but its zones are simulated buffers. It is now labelled "simulated buffers".
10. **Swarm screenshots showed different numbers from the text** (43,362 vs 42,450). A footnote now explains that the screenshots are single moments from the live lab.

### Presentation

11. Title slide: "Kritical Hacks 2026" wrapped onto the team line; it is now on one line.
12. Title slide: the "AEROSENTINEL( AI-Powered" typo is fixed.
13. Title slide: justified text left big gaps; it is now left-aligned.
14. Band captions used a grey-to-white gradient, so the first words were unreadable on teal. They are now solid white; the teal band stays.
15. The problem slide had a "Technology stack" line, which does not belong on a problem slide. It is replaced with "WHY NOW".
16. Business model: indicative pricing and a competitor line (Wing OpenSky, ANRA, Altitude Angel) are added.
17. The Q&A slides are now hidden backup slides. Jump to them only when asked.
18. Q&A: added the toughest question ("Isn't the baseline a strawman?") and made the ML answer honest.

## A* route planning (added before the final)

The slides said "A* pathfinding", but the planner used one fixed detour. That detour flew into a red zone on 6 of the 12 hub-to-hub routes, so those routes were rejected.

`backend/app/services/astar.py` now runs a real A* search:

- The airspace is a grid of 100 m cells. Red zones are blocked, with a 300 m safety margin.
- Bird hotspots and weather cells make cells more expensive. Towers and the metro are covered under "Restriction layers" below.
- The heuristic is straight-line distance.
- The path is smoothed with line-of-sight shortcuts.

Results:

- All 12 routes get a safe corridor.
- Connaught Place → Gurugram goes around IGI Airport and Central Vista, avoids 3 towers that sit on the straight line, and flies 1.34 km over the metro instead of 1.55 km. The detour is +1.48 km (19.85 → 21.33 km).
- Dwarka → Noida is still auto-rejected, now for the right reason: the battery reserve.
- A route takes 0.1–1.1 s to plan and is cached.
- pytest: 30 passed, including 9 A* tests and 4 TinyFish Agent + Browser tests.

**Demo:** in Missions, plan Gurugram → Connaught Place. The A* card shows the straight line vs the safe corridor and the zones avoided.

### Restriction layers (added last)

- **Safdarjung Airport** (2 km) and **Hindon Air Force Station** (4 km) are now hard red zones. The radii are simulated buffers; say so if asked.
- **646 buildings of 30 m or more** from OpenStreetMap are hard obstacles, with 50 m of clearance. Within 400 m of a hub the drone takes off and lands vertically, so towers there are exempt. Without that rule Connaught Place (29 towers within 1 km) would be unreachable.
- **The whole DMRC metro network** (218 stations) is a restricted 100 m corridor that costs 9× to fly over. A* crosses at right angles instead of following a line. It cannot be a hard wall, because every hub sits next to a metro line.
- The grid is now 100 m (it was 250 m), so it resolves single towers. Planning takes 0.1–1.1 s per route and is cached.
- Both layers are on the overview map as toggles.

Honest limits a judge may raise:

- OSM height coverage is incomplete. 646 towers is what is mapped, not every tall building in Delhi.
- Only DMRC lines are in. Noida's Aqua Line, Rapid Metro Gurugram and the RRTS are not.
- Missions created before this change keep their old route until they are re-planned.
- The Swarm Lab is a separate frontend simulation and does not use these layers.

## Still weak: only the team can fix these

- **The Delhi model itself is still synthetic.** The method is now proven on real flights (slide 9), but the deployed Delhi model has not seen a real Delhi flight. The fix is pilot flight logs from one operator.
- **No team slide.** Judges like to see names and roles. Add one if the format allows.
- **Too long for a 5–7 minute pitch.** There are 20 visible slides. Suggested cut:
  - Keep: 1, 2, 3, 4, 5, 8, 9, 12, 13, 14, 17, 18, 20.
  - Skip if short on time: 6, 7, 10, 11, 15, 16, 19.
- **"Defence drone launches" user segment.** It does not fit a delivery-traffic product; drop it or be ready to defend it.
- **The prices are assumptions.** Say "indicative" out loud.
- **Market size is not on the slides.** Have one sourced number ready.
- **Rehearse the demo path:**
  1. Swarm Lab: OFF → ON.
  2. Release a bird flock.
  3. AI/ML Risk Engine: dust-storm preset.
  4. Missions: Gurugram → Connaught Place (A* routes around IGI and Central Vista), then Dwarka → Noida (auto-rejected for battery reserve).
