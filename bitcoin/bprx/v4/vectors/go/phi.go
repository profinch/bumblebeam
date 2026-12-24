package main

import "math"

// logCDF returns ln P[Binomial(q, p) <= m].
func logCDF(q, m int, p float64) float64 {
	if p <= 0 {
		return 0
	}
	if p >= 1 {
		if m >= q {
			return 0
		}
		return math.Inf(-1)
	}
	lq, _ := math.Lgamma(float64(q) + 1)
	lp, l1p := math.Log(p), math.Log1p(-p)
	terms := make([]float64, 0, m+1)
	mx := math.Inf(-1)
	for i := 0; i <= m && i <= q; i++ {
		li, _ := math.Lgamma(float64(i) + 1)
		lr, _ := math.Lgamma(float64(q-i) + 1)
		t := lq - li - lr + float64(i)*lp + float64(q-i)*l1p
		terms = append(terms, t)
		if t > mx {
			mx = t
		}
	}
	s := 0.0
	for _, t := range terms {
		s += math.Exp(t - mx)
	}
	return mx + math.Log(s)
}

// phi: the least share with 2^96 * P[Binomial(q, phi) <= m] <= 2^-40.
func phi(q, m int) float64 {
	target := -136 * math.Ln2
	lo, hi := 0.0, 1.0
	for it := 0; it < 200; it++ {
		mid := (lo + hi) / 2
		if logCDF(q, m, mid) <= target {
			hi = mid
		} else {
			lo = mid
		}
	}
	return hi
}
