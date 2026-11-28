import { DEFAULT } from "../src/config.ts";
import { Simulation } from "../src/simulation.ts";

// Keep the experiment and output time fixed; change only temporal refinement.
const rows = [1, 2, 4, 8].map(refinement => {
  const sim = new Simulation(DEFAULT, { refinement });
  sim.start();
  sim.step(30);
  const sample = sim.snapshot();
  return { refinement, seconds: sample.time, brokenEdges: sample.broken, detached: sample.detached,
    peakForceN: sample.peakForce, massKg: sample.mass };
});

const sim = new Simulation(DEFAULT, { damping: 0 });
sim.start();
const mechanical = s => s.elasticEnergy + s.glassKinetic + s.impactorEnergy + s.gravityEnergy + s.contactEnergy;
const initial = sim.snapshot();
const initialMomentum = sim.normalMomentum();
sim.step(30);
const final = sim.snapshot();
const report = {
  version: "0.1.0", config: DEFAULT, runtime: process.version, rows,
  undampedEnergyAudit: {
    seconds: final.time,
    inputKineticJ: initial.impactorEnergy,
    brokenHingeEnergyRemovedJ: final.removedElasticEnergy,
    residualAfterBrokenHingesJ: mechanical(initial) - mechanical(final) - final.removedElasticEnergy,
    normalImpulseResidualNs: sim.normalMomentum() - initialMomentum - sim.supportImpulse,
  },
};
console.log(JSON.stringify(report, null, 2));
