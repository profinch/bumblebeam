package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"strconv"
)

type caseIn struct {
	Name string `json:"name"`
	Kind string `json:"kind"`
	Feed struct {
		Seed  string      `json:"ed25519_seed"`
		N     uint64      `json:"N"`
		Seq   uint64      `json:"seq"`
		Prev  string      `json:"prev"`
		Time  uint64      `json:"time"`
		State [][2]string `json:"state"`
	} `json:"feed"`
	PartsBody string `json:"parts_body"`
	Q         int    `json:"q"`
	Store     []struct {
		J0   string `json:"j0"`
		H    int    `json:"h"`
		Node string `json:"node"`
	} `json:"store"`
	Truth []struct {
		J string `json:"j"`
		N uint32 `json:"n"`
		X string `json:"x"`
	} `json:"truth"`
	Record    string `json:"record"`
	FeedState struct {
		Seq   uint64      `json:"seq"`
		Prev  string      `json:"prev"`
		State [][2]string `json:"state"`
	} `json:"feed_state"`
	Held [][2]string `json:"held"`
	Eps  float64     `json:"eps"`
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func bigOf(s string) *big.Int {
	v, ok := new(big.Int).SetString(s, 10)
	if !ok {
		panic("bad decimal " + s)
	}
	return v
}

func ivs(x [][2]string) []Iv {
	var out []Iv
	for _, p := range x {
		out = append(out, Iv{bigOf(p[0]), bigOf(p[1])})
	}
	return out
}

func truthOf(c *caseIn) Truth {
	t := Truth{}
	for _, e := range c.Truth {
		t[must(strconv.ParseUint(e.J, 10, 64))] = struct {
			N uint32
			X []byte
		}{e.N, must(hex.DecodeString(e.X))}
	}
	return t
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: bprxvec cases.json out.json")
		os.Exit(2)
	}
	var in struct {
		Spec  string   `json:"spec"`
		Cases []caseIn `json:"cases"`
	}
	if err := json.Unmarshal(must(os.ReadFile(os.Args[1])), &in); err != nil {
		panic(err)
	}
	var results []any
	for i := range in.Cases {
		c := &in.Cases[i]
		switch c.Kind {
		case "produce":
			pi := ProduceIn{
				Seed:      must(hex.DecodeString(c.Feed.Seed)),
				N:         c.Feed.N,
				Seq:       c.Feed.Seq,
				Prev:      must(hex.DecodeString(c.Feed.Prev)),
				Time:      c.Feed.Time,
				State:     ivs(c.Feed.State),
				PartsBody: must(hex.DecodeString(c.PartsBody)),
				Q:         c.Q,
				Truth:     truthOf(c),
			}
			for _, s := range c.Store {
				var n H32
				copy(n[:], must(hex.DecodeString(s.Node)))
				pi.Store = append(pi.Store, StoreNode{must(strconv.ParseUint(s.J0, 10, 64)), s.H, n})
			}
			out, err := produce(pi)
			if err != nil {
				panic(fmt.Sprintf("%s: %v", c.Name, err))
			}
			out.Name = c.Name
			results = append(results, out)
		case "judge":
			out := judge(JudgeIn{
				Record: must(hex.DecodeString(c.Record)),
				Seq:    c.FeedState.Seq,
				Prev:   must(hex.DecodeString(c.FeedState.Prev)),
				State:  ivs(c.FeedState.State),
				Held:   ivs(c.Held),
				Eps:    c.Eps,
				Truth:  truthOf(c),
			})
			out.Name = c.Name
			fmt.Fprintf(os.Stderr, "%s: %s %s\n", c.Name, out.Verdict, out.Reason)
			results = append(results, out)
		default:
			panic("unknown kind " + c.Kind)
		}
	}
	b := must(json.MarshalIndent(map[string]any{"results": results}, "", "  "))
	if err := os.WriteFile(os.Args[2], append(b, '\n'), 0o644); err != nil {
		panic(err)
	}
}
