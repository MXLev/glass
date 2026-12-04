// Port of the solver's Float64 inner loops. Edge order and operation order
// affect the times of fractures. Build without reassociation or contraction.
typedef struct {
    int node[4];
    double a[4];
    double stiffness, stress_factor, critical, work;
    double reserve, arrival;
    int index, treated;
} Hinge;

typedef struct { int glass, film; double stiffness, viscosity; } Bond;
typedef struct { int a, b; double rest, stiffness; } Membrane;
_Static_assert(sizeof(Hinge) == 104 && sizeof(Bond) == 24 && sizeof(Membrane) == 24, "JS layout");

static inline double maximum(double a, double b) { return __builtin_wasm_max_f64(a, b); }

int hinges(const Hinge *rows, int count, const double *z, double *force, int nodes,
           double *stress, int *candidates, double *stats, int fracture, double time, double compression) {
    __builtin_memset(force, 0, nodes * sizeof(double));
    int found = 0;
    double peak = 0, elastic = 0;
    for (int i = 0; i < count; ++i) {
        const Hinge *r = rows + i;
        const int n0 = r->node[0], n1 = r->node[1], n2 = r->node[2], n3 = r->node[3];
        const double angle = r->a[0]*z[n0] + r->a[1]*z[n1] + r->a[2]*z[n2] + r->a[3]*z[n3];
        const double moment = r->stiffness * angle;
        force[n0] -= moment*r->a[0]; force[n1] -= moment*r->a[1];
        force[n2] -= moment*r->a[2]; force[n3] -= moment*r->a[3];
        const double s = __builtin_fabs(angle)*r->stress_factor, energy = 0.5*moment*angle;
        stress[r->index] = s;
        peak = maximum(peak, s);
        elastic += energy;
        if (!fracture) continue;
        int open = r->treated ? energy + r->reserve >= r->work && (s - compression >= r->critical || time >= r->arrival)
                              : s >= r->critical && energy >= r->work;
        if (open) candidates[found++] = r->index;
    }
    stats[0] = peak; stats[1] = elastic;
    return found;
}

void interlayer(const Bond *bonds, int num_bonds, const Membrane *edges, int num_edges,
                const double *z, const double *vz, double *force, const double *film_z,
                const double *film_v, double *film_force, int nodes, double *stats) {
    __builtin_memset(film_force, 0, nodes * sizeof(double));
    double energy = 0, power = 0, opening = 0;
    for (int i = 0; i < num_bonds; ++i) {
        const Bond *b = bonds+i;
        const double d = z[b->glass] - film_z[b->film], v = vz[b->glass] - film_v[b->film];
        const double f = b->stiffness*d + b->viscosity*v;
        force[b->glass] -= f;
        film_force[b->film] += f;
        energy += 0.5*b->stiffness*d*d;
        power += b->viscosity*v*v;
        opening = maximum(opening, __builtin_fabs(d));
    }
    // Each lane reads immutable positions. Scatter and energy accumulation
    // remain in mesh order even when the two elements share a node.
    typedef double Pair __attribute__((vector_size(16)));
    int i = 0;
    for (; i + 1 < num_edges; i += 2) {
        const Membrane *a = edges+i, *b = edges+i+1;
        const Pair dz = {film_z[a->b] - film_z[a->a], film_z[b->b] - film_z[b->a]};
        const Pair rest = {a->rest, b->rest}, k = {a->stiffness, b->stiffness};
        const Pair stretched = __builtin_wasm_sqrt_f64x2(rest*rest + dz*dz);
        const Pair extension = dz*dz / (stretched+rest);
        const Pair f = k*extension*dz / stretched;
        const Pair work = 0.5*k*extension*extension;
        film_force[a->a] += f[0]; film_force[a->b] -= f[0];
        film_force[b->a] += f[1]; film_force[b->b] -= f[1];
        energy += work[0]; energy += work[1];
    }
    if (i < num_edges) {
        const Membrane *e = edges+i;
        const double dz = film_z[e->b] - film_z[e->a], rest = e->rest;
        const double stretched = __builtin_sqrt(rest*rest + dz*dz);
        const double extension = dz*dz / (stretched+rest);
        const double f = e->stiffness*extension*dz / stretched;
        film_force[e->a] += f;
        film_force[e->b] -= f;
        energy += 0.5*e->stiffness*extension*extension;
    }
    stats[2] = energy; stats[3] = power; stats[4] = opening;
}
