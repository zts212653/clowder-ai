package relay

import (
	"errors"
	"fmt"
	"strings"
)

type qrSpec struct {
	version    int
	ecPerBlock int
	g1Blocks   int
	g1Data     int
	g2Blocks   int
	g2Data     int
	align      []int
}

// ISO/IEC 18004 Error Correction Level L specifications for Versions 1..20 (up to 858 bytes).
var qrSpecsL = []qrSpec{
	{1, 7, 1, 19, 0, 0, nil},
	{2, 10, 1, 34, 0, 0, []int{6, 18}},
	{3, 15, 1, 55, 0, 0, []int{6, 22}},
	{4, 20, 1, 80, 0, 0, []int{6, 26}},
	{5, 26, 1, 108, 0, 0, []int{6, 30}},
	{6, 18, 2, 68, 0, 0, []int{6, 34}},
	{7, 20, 2, 78, 0, 0, []int{6, 22, 38}},
	{8, 24, 2, 97, 0, 0, []int{6, 24, 42}},
	{9, 30, 2, 116, 0, 0, []int{6, 26, 46}},
	{10, 18, 2, 68, 2, 69, []int{6, 28, 50}},
	{11, 20, 4, 81, 0, 0, []int{6, 30, 54}},
	{12, 24, 2, 92, 2, 93, []int{6, 32, 58}},
	{13, 26, 4, 107, 0, 0, []int{6, 34, 62}},
	{14, 30, 3, 115, 1, 116, []int{6, 26, 46, 66}},
	{15, 22, 5, 87, 1, 88, []int{6, 26, 48, 70}},
	{16, 24, 5, 98, 1, 99, []int{6, 26, 50, 74}},
	{17, 28, 1, 107, 5, 108, []int{6, 30, 54, 78}},
	{18, 30, 5, 120, 1, 121, []int{6, 30, 56, 82}},
	{19, 28, 3, 113, 4, 114, []int{6, 30, 58, 86}},
	{20, 28, 3, 107, 5, 108, []int{6, 34, 62, 90}},
}

// ISO/IEC 18004 Error Correction Level H specifications for Versions 1..10 (up to 119 bytes, ~30% recovery).
var qrSpecsH = []qrSpec{
	{1, 17, 1, 9, 0, 0, nil},
	{2, 28, 1, 16, 0, 0, []int{6, 18}},
	{3, 22, 2, 13, 0, 0, []int{6, 22}},
	{4, 16, 4, 9, 0, 0, []int{6, 26}},
	{5, 22, 2, 11, 2, 12, []int{6, 30}},
	{6, 28, 4, 15, 0, 0, []int{6, 34}},
	{7, 26, 4, 13, 1, 14, []int{6, 22, 38}},
	{8, 26, 4, 14, 2, 15, []int{6, 24, 42}},
	{9, 24, 4, 12, 4, 13, []int{6, 26, 46}},
	{10, 28, 6, 15, 2, 16, []int{6, 28, 50}},
}

func (s qrSpec) totalDataBytes() int {
	return s.g1Blocks*s.g1Data + s.g2Blocks*s.g2Data
}

// EncodeQR encodes raw bytes into an ISO/IEC 18004 QR Code matrix (Byte mode, ECC Level L).
func EncodeQR(data []byte) ([][]bool, error) {
	return encodeQRWithSpecs(data, qrSpecsL, 1, 1)
}

// EncodeQRHigh encodes raw bytes using ECC Level H (~30% error correction, suitable for center emblem overlay).
// minVersion can be set to 2 to guarantee at least a 25x25 matrix for clean center emblem clearance.
func EncodeQRHigh(data []byte, minVersion int) ([][]bool, error) {
	return encodeQRWithSpecs(data, qrSpecsH, 2, minVersion) // ECC Level H format bits = 10 (2)
}

func encodeQRWithSpecs(data []byte, specs []qrSpec, eccFormatBits int, minVersion int) ([][]bool, error) {
	if len(data) == 0 {
		return nil, errors.New("empty qr payload")
	}
	var spec *qrSpec
	for i := range specs {
		s := &specs[i]
		if s.version < minVersion {
			continue
		}
		countBits := 8
		if s.version >= 10 {
			countBits = 16
		}
		neededBits := 4 + countBits + len(data)*8
		if neededBits <= s.totalDataBytes()*8 {
			spec = s
			break
		}
	}
	if spec == nil {
		return nil, fmt.Errorf("qr payload too large (%d bytes)", len(data))
	}

	codewords := buildDataCodewords(data, *spec)
	finalBytes := interleaveWithECC(codewords, *spec)

	size := spec.version*4 + 17
	baseMod := make([][]bool, size)
	isFunc := make([][]bool, size)
	for y := 0; y < size; y++ {
		baseMod[y] = make([]bool, size)
		isFunc[y] = make([]bool, size)
	}
	drawFunctionPatterns(baseMod, isFunc, *spec)
	placeDataBits(baseMod, isFunc, finalBytes)

	// Evaluate all 8 masks and choose minimum penalty score.
	bestMask := 0
	bestPenalty := int(^uint(0) >> 1)
	var bestGrid [][]bool
	for mask := 0; mask < 8; mask++ {
		cand := cloneGrid(baseMod)
		applyMask(cand, isFunc, mask)
		drawFormatBits(cand, eccFormatBits, mask)
		if spec.version >= 7 {
			drawVersionBits(cand, spec.version)
		}
		p := evaluatePenalty(cand)
		if p < bestPenalty {
			bestPenalty = p
			bestMask = mask
			bestGrid = cand
		}
	}
	_ = bestMask
	return bestGrid, nil
}

// renderQRPathSVG renders a boolean QR matrix into an anti-aliased, run-length merged SVG path
// with pure-black foreground and no crispEdges attribute (which bloats dark modules and crushes
// finder white rings under fractional WebKit/CoreGraphics scaling).
func renderQRPathSVG(grid [][]bool, quiet int) string {
	n := len(grid)
	total := n + quiet*2
	var path strings.Builder
	for y := 0; y < n; y++ {
		for x := 0; x < n; {
			if !grid[y][x] {
				x++
				continue
			}
			run := 1
			for x+run < n && grid[y][x+run] {
				run++
			}
			fmt.Fprintf(&path, "M%d,%dh%dv1h-%dz", x+quiet, y+quiet, run, run)
			x += run
		}
	}
	return fmt.Sprintf(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d"><rect width="100%%" height="100%%" fill="#ffffff"/><path d="%s" fill="#000000"/></svg>`,
		total, total, path.String(),
	)
}

// RenderQRSVG renders text as a monochrome SVG QR code with an ISO/IEC 18004 4-module quiet zone.
func RenderQRSVG(text string) (string, error) {
	grid, err := EncodeQR([]byte(text))
	if err != nil {
		return "", err
	}
	return renderQRPathSVG(grid, 4), nil
}

// RenderRoundedQRSVG renders a refined rounded-module QR SVG suitable for short invite pass cards.
// When reserveCenter is true and the payload fits within ECC Level H (~30% error recovery),
// a small quiet square is cleared in the center so the UI can safely place a mini brand emblem.
// High-density payloads (>33 modules, e.g. offline friend cards) fall back to solid merged-path
// modules with a 4-module quiet zone so 1x displays remain reliably scannable.
func RenderRoundedQRSVG(text string, reserveCenter bool) (svg string, hasCenter bool, err error) {
	var grid [][]bool
	if reserveCenter {
		if g, herr := EncodeQRHigh([]byte(text), 2); herr == nil {
			grid = g
			hasCenter = true
		}
	}
	if grid == nil {
		g, lerr := EncodeQR([]byte(text))
		if lerr != nil {
			return "", false, lerr
		}
		grid = g
		hasCenter = false
	}

	n := len(grid)
	if !hasCenter && n > 33 {
		return renderQRPathSVG(grid, 4), false, nil
	}
	quiet := 2
	total := n + quiet*2

	// Determine conservative center quiet window (<= ~7-10% of modules, well under 30% ECC H budget).
	cMin, cMax := -1, -1
	if hasCenter && n >= 25 {
		half := 2 // 5x5 window for 25x25..29x29
		if n >= 33 {
			half = 3 // 7x7 window for 33x33+
		}
		mid := n / 2
		cMin = mid - half
		cMax = mid + half
	} else {
		hasCenter = false
	}

	inFinder := func(x, y int) bool {
		return (x < 7 && y < 7) || (x >= n-7 && y < 7) || (x < 7 && y >= n-7)
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d"><rect width="100%%" height="100%%" fill="#ffffff"/>`, total, total)

	// Draw 3 rounded finder patterns cleanly.
	for _, pos := range [][2]int{{0, 0}, {n - 7, 0}, {0, n - 7}} {
		ox, oy := pos[0]+quiet, pos[1]+quiet
		fmt.Fprintf(&sb, `<rect x="%d" y="%d" width="7" height="7" rx="1.5" fill="#171715"/>`, ox, oy)
		fmt.Fprintf(&sb, `<rect x="%d" y="%d" width="5" height="5" rx="0.9" fill="#ffffff"/>`, ox+1, oy+1)
		fmt.Fprintf(&sb, `<rect x="%d" y="%d" width="3" height="3" rx="0.6" fill="#171715"/>`, ox+2, oy+2)
	}

	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			if !grid[y][x] || inFinder(x, y) {
				continue
			}
			if hasCenter && x >= cMin && x <= cMax && y >= cMin && y <= cMax {
				continue
			}
			fmt.Fprintf(&sb, `<rect x="%d.08" y="%d.08" width="0.84" height="0.84" rx="0.26" fill="#171715"/>`, x+quiet, y+quiet)
		}
	}
	sb.WriteString(`</svg>`)
	return sb.String(), hasCenter, nil
}

// RenderQRUnicode renders text as compact UTF-8 half-block art for terminal output.
func RenderQRUnicode(text string) (string, error) {
	grid, err := EncodeQR([]byte(text))
	if err != nil {
		return "", err
	}
	n := len(grid)
	quiet := 2
	total := n + quiet*2
	at := func(x, y int) bool {
		gx, gy := x-quiet, y-quiet
		if gx < 0 || gy < 0 || gx >= n || gy >= n {
			return false
		}
		return grid[gy][gx]
	}
	var sb strings.Builder
	for y := 0; y < total; y += 2 {
		for x := 0; x < total; x++ {
			top := at(x, y)
			bot := false
			if y+1 < total {
				bot = at(x, y+1)
			}
			switch {
			case top && bot:
				sb.WriteString("█")
			case top && !bot:
				sb.WriteString("▀")
			case !top && bot:
				sb.WriteString("▄")
			default:
				sb.WriteString(" ")
			}
		}
		sb.WriteByte('\n')
	}
	return sb.String(), nil
}

type bitBuf struct {
	bits []bool
}

func (b *bitBuf) appendBits(val, length int) {
	for i := length - 1; i >= 0; i-- {
		b.bits = append(b.bits, ((val>>i)&1) != 0)
	}
}

func buildDataCodewords(data []byte, spec qrSpec) []byte {
	var bb bitBuf
	bb.appendBits(0x4, 4) // Byte mode indicator
	countBits := 8
	if spec.version >= 10 {
		countBits = 16
	}
	bb.appendBits(len(data), countBits)
	for _, ch := range data {
		bb.appendBits(int(ch), 8)
	}
	capBits := spec.totalDataBytes() * 8
	term := capBits - len(bb.bits)
	if term > 4 {
		term = 4
	}
	bb.appendBits(0, term)
	for len(bb.bits)%8 != 0 {
		bb.bits = append(bb.bits, false)
	}
	padBytes := []int{0xEC, 0x11}
	for i := 0; len(bb.bits) < capBits; i++ {
		bb.appendBits(padBytes[i%2], 8)
	}
	out := make([]byte, len(bb.bits)/8)
	for i := range out {
		var v byte
		for j := 0; j < 8; j++ {
			if bb.bits[i*8+j] {
				v |= 1 << (7 - j)
			}
		}
		out[i] = v
	}
	return out
}

func gfMul(x, y byte) byte {
	var z byte
	for i := 7; i >= 0; i-- {
		z = (z << 1) ^ ((z >> 7) * 0x1D)
		if ((y >> i) & 1) != 0 {
			z ^= x
		}
	}
	return z
}

func rsGenerator(degree int) []byte {
	poly := make([]byte, degree)
	poly[degree-1] = 1
	root := byte(1)
	for i := 0; i < degree; i++ {
		for j := 0; j < degree; j++ {
			poly[j] = gfMul(poly[j], root)
			if j+1 < degree {
				poly[j] ^= poly[j+1]
			}
		}
		root = gfMul(root, 0x02)
	}
	return poly
}

func rsRemainder(data, gen []byte) []byte {
	rem := make([]byte, len(gen))
	for _, b := range data {
		factor := b ^ rem[0]
		copy(rem, rem[1:])
		rem[len(rem)-1] = 0
		for i, g := range gen {
			rem[i] ^= gfMul(g, factor)
		}
	}
	return rem
}

func interleaveWithECC(data []byte, spec qrSpec) []byte {
	gen := rsGenerator(spec.ecPerBlock)
	totalBlocks := spec.g1Blocks + spec.g2Blocks
	dataBlocks := make([][]byte, 0, totalBlocks)
	eccBlocks := make([][]byte, 0, totalBlocks)

	pos := 0
	for i := 0; i < spec.g1Blocks; i++ {
		blk := data[pos : pos+spec.g1Data]
		pos += spec.g1Data
		dataBlocks = append(dataBlocks, blk)
		eccBlocks = append(eccBlocks, rsRemainder(blk, gen))
	}
	for i := 0; i < spec.g2Blocks; i++ {
		blk := data[pos : pos+spec.g2Data]
		pos += spec.g2Data
		dataBlocks = append(dataBlocks, blk)
		eccBlocks = append(eccBlocks, rsRemainder(blk, gen))
	}

	maxDataLen := spec.g1Data
	if spec.g2Data > maxDataLen {
		maxDataLen = spec.g2Data
	}
	out := make([]byte, 0, len(data)+totalBlocks*spec.ecPerBlock)
	for i := 0; i < maxDataLen; i++ {
		for _, blk := range dataBlocks {
			if i < len(blk) {
				out = append(out, blk[i])
			}
		}
	}
	for i := 0; i < spec.ecPerBlock; i++ {
		for _, blk := range eccBlocks {
			out = append(out, blk[i])
		}
	}
	return out
}

func drawFunctionPatterns(mod, isFunc [][]bool, spec qrSpec) {
	size := len(mod)
	setFn := func(x, y int, dark bool) {
		if x >= 0 && y >= 0 && x < size && y < size {
			mod[y][x] = dark
			isFunc[y][x] = true
		}
	}

	// Timing patterns
	for i := 0; i < size; i++ {
		setFn(6, i, i%2 == 0)
		setFn(i, 6, i%2 == 0)
	}

	// 3 Finder patterns + separators
	drawFinder := func(cx, cy int) {
		for dy := -4; dy <= 4; dy++ {
			for dx := -4; dx <= 4; dx++ {
				dist := maxAbs(dx, dy)
				setFn(cx+dx, cy+dy, dist != 2 && dist != 4)
			}
		}
	}
	drawFinder(3, 3)
	drawFinder(size-4, 3)
	drawFinder(3, size-4)

	// Alignment patterns
	for i, cy := range spec.align {
		for j, cx := range spec.align {
			if (i == 0 && j == 0) || (i == 0 && j == len(spec.align)-1) || (i == len(spec.align)-1 && j == 0) {
				continue
			}
			for dy := -2; dy <= 2; dy++ {
				for dx := -2; dx <= 2; dx++ {
					setFn(cx+dx, cy+dy, maxAbs(dx, dy) != 1)
				}
			}
		}
	}

	// Reserve format info areas + dark module
	for i := 0; i <= 8; i++ {
		if i != 6 {
			setFn(8, i, false)
			setFn(i, 8, false)
		}
	}
	for i := size - 8; i < size; i++ {
		setFn(8, i, false)
		setFn(i, 8, false)
	}
	setFn(8, size-8, true)

	// Reserve version info areas for version >= 7
	if spec.version >= 7 {
		for i := 0; i < 6; i++ {
			for j := 0; j < 3; j++ {
				setFn(size-11+j, i, false)
				setFn(i, size-11+j, false)
			}
		}
	}
}

func placeDataBits(mod, isFunc [][]bool, data []byte) {
	size := len(mod)
	bitIdx := 0
	totalBits := len(data) * 8
	for right := size - 1; right >= 1; right -= 2 {
		if right == 6 {
			right = 5
		}
		upward := ((right + 1) & 2) == 0
		for vert := 0; vert < size; vert++ {
			y := vert
			if upward {
				y = size - 1 - vert
			}
			for j := 0; j < 2; j++ {
				x := right - j
				if !isFunc[y][x] {
					dark := false
					if bitIdx < totalBits {
						dark = ((data[bitIdx>>3] >> (7 - (bitIdx & 7))) & 1) != 0
						bitIdx++
					}
					mod[y][x] = dark
				}
			}
		}
	}
}

func applyMask(mod, isFunc [][]bool, mask int) {
	size := len(mod)
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			if isFunc[y][x] {
				continue
			}
			var inv bool
			switch mask {
			case 0:
				inv = (x+y)%2 == 0
			case 1:
				inv = y%2 == 0
			case 2:
				inv = x%3 == 0
			case 3:
				inv = (x+y)%3 == 0
			case 4:
				inv = (x/3+y/2)%2 == 0
			case 5:
				inv = (x*y)%2+(x*y)%3 == 0
			case 6:
				inv = ((x*y)%2+(x*y)%3)%2 == 0
			case 7:
				inv = ((x+y)%2+(x*y)%3)%2 == 0
			}
			if inv {
				mod[y][x] = !mod[y][x]
			}
		}
	}
}

func drawFormatBits(mod [][]bool, eccFormatBits, mask int) {
	size := len(mod)
	data := (eccFormatBits << 3) | mask
	rem := data
	for i := 0; i < 10; i++ {
		rem = (rem << 1) ^ ((rem >> 9) * 0x537)
	}
	bits := ((data << 10) | rem) ^ 0x5412

	bit := func(i int) bool { return ((bits >> i) & 1) != 0 }

	// Copy 1: around top-left finder
	for i := 0; i <= 5; i++ {
		mod[i][8] = bit(i)
	}
	mod[7][8] = bit(6)
	mod[8][8] = bit(7)
	mod[8][7] = bit(8)
	for i := 9; i < 15; i++ {
		mod[8][14-i] = bit(i)
	}

	// Copy 2: top-right & bottom-left
	for i := 0; i < 8; i++ {
		mod[8][size-1-i] = bit(i)
	}
	for i := 8; i < 15; i++ {
		mod[size-15+i][8] = bit(i)
	}
	mod[size-8][8] = true
}

func drawVersionBits(mod [][]bool, version int) {
	size := len(mod)
	rem := version
	for i := 0; i < 12; i++ {
		rem = (rem << 1) ^ ((rem >> 11) * 0x1F25)
	}
	bits := (version << 12) | rem
	for i := 0; i < 18; i++ {
		dark := ((bits >> i) & 1) != 0
		a := size - 11 + i%3
		b := i / 3
		mod[b][a] = dark
		mod[a][b] = dark
	}
}

func evaluatePenalty(mod [][]bool) int {
	size := len(mod)
	score := 0

	// Rule 1: adjacent same-color runs >= 5
	for y := 0; y < size; y++ {
		runColor := mod[y][0]
		runLen := 1
		for x := 1; x < size; x++ {
			if mod[y][x] == runColor {
				runLen++
			} else {
				if runLen >= 5 {
					score += runLen - 2
				}
				runColor = mod[y][x]
				runLen = 1
			}
		}
		if runLen >= 5 {
			score += runLen - 2
		}
	}
	for x := 0; x < size; x++ {
		runColor := mod[0][x]
		runLen := 1
		for y := 1; y < size; y++ {
			if mod[y][x] == runColor {
				runLen++
			} else {
				if runLen >= 5 {
					score += runLen - 2
				}
				runColor = mod[y][x]
				runLen = 1
			}
		}
		if runLen >= 5 {
			score += runLen - 2
		}
	}

	// Rule 2: 2x2 same-color blocks
	for y := 0; y < size-1; y++ {
		for x := 0; x < size-1; x++ {
			c := mod[y][x]
			if c == mod[y][x+1] && c == mod[y+1][x] && c == mod[y+1][x+1] {
				score += 3
			}
		}
	}

	// Rule 4: dark ratio balance
	dark := 0
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			if mod[y][x] {
				dark++
			}
		}
	}
	total := size * size
	k := (absInt(dark*20-total*10) + total - 1) / total
	if k > 0 {
		score += (k - 1) * 10
	}
	return score
}

func cloneGrid(src [][]bool) [][]bool {
	out := make([][]bool, len(src))
	for i := range src {
		out[i] = append([]bool(nil), src[i]...)
	}
	return out
}

func maxAbs(a, b int) int {
	a = absInt(a)
	b = absInt(b)
	if a > b {
		return a
	}
	return b
}

func absInt(x int) int {
	if x < 0 {
		return -x
	}
	return x
}
