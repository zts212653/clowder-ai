package usage

import (
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Period represents a query window: today | 24h | 7d | 30d | 90d | all | YYYY-MM-DD..YYYY-MM-DD.
type Period string

const (
	PeriodToday Period = "today"
	Period24h   Period = "24h"
	Period7d    Period = "7d"
	Period30d   Period = "30d"
	Period90d   Period = "90d"
	PeriodAll   Period = "all"
)

type Totals struct {
	InputTokens      int     `json:"inputTokens"`
	OutputTokens     int     `json:"outputTokens"`
	CacheReadTokens  int     `json:"cacheReadTokens"`
	CacheWriteTokens int     `json:"cacheWriteTokens"`
	ReasoningTokens  int     `json:"reasoningTokens"`
	TotalTokens      int     `json:"totalTokens"`
	CacheHitRate     float64 `json:"cacheHitRate"` // 0..1
	Calls            int     `json:"calls"`
	Errors           int     `json:"errors"`
	ToolCalls        int     `json:"toolCalls"`
	CostUSD          float64 `json:"costUsd"`
	DurationMS       int64   `json:"durationMs"`
	MedianTPS        float64 `json:"medianTps"`
	MedianTTFTMS     int64   `json:"medianTtftMs"`
	SpeedSamples     int     `json:"speedSamples"`
}

type CostBreakdown struct {
	Key     string  `json:"key"`
	Calls   int     `json:"calls"`
	Tokens  int64   `json:"tokens"`
	CostUSD float64 `json:"costUsd"`
}

type Bucket struct {
	Key              string  `json:"key"`
	Label            string  `json:"label"`
	InputTokens      int     `json:"inputTokens"`
	OutputTokens     int     `json:"outputTokens"`
	CacheReadTokens  int     `json:"cacheReadTokens"`
	CacheWriteTokens int     `json:"cacheWriteTokens"`
	ReasoningTokens  int     `json:"reasoningTokens"`
	TotalTokens      int     `json:"totalTokens"`
	Calls            int     `json:"calls"`
	Errors           int     `json:"errors"`
	CostUSD          float64 `json:"costUsd"`
}

type AgentGroup struct {
	AgentID      string     `json:"agentId"`
	Name         string     `json:"name"`
	Avatar       string     `json:"avatar,omitempty"`
	Color        string     `json:"color,omitempty"`
	Adapter      string     `json:"adapter,omitempty"`
	Totals       Totals     `json:"totals"`
	LastActiveAt *time.Time `json:"lastActiveAt,omitempty"`
}

type ModelGroup struct {
	Model         string      `json:"model"`
	DisplayName   string      `json:"displayName,omitempty"`
	Adapter       string      `json:"adapter,omitempty"`
	Price         *ModelPrice `json:"price,omitempty"`
	PriceSource   string      `json:"priceSource"` // custom | catalog | reported | unpriced
	MixedEstimate bool        `json:"mixedEstimate,omitempty"`
	Totals        Totals      `json:"totals"`
}

type ProjectGroup struct {
	ProjectID string `json:"projectId"`
	Name      string `json:"name"`
	Totals    Totals `json:"totals"`
}

type TopicGroup struct {
	TopicID      string     `json:"topicId"`
	Title        string     `json:"title"`
	ProjectID    string     `json:"projectId,omitempty"`
	ProjectName  string     `json:"projectName,omitempty"`
	Totals       Totals     `json:"totals"`
	LastActiveAt *time.Time `json:"lastActiveAt,omitempty"`
}

type HourBucket struct {
	Hour    int     `json:"hour"` // 0..23
	Calls   int     `json:"calls"`
	Tokens  int     `json:"tokens"`
	CostUSD float64 `json:"costUsd"`
}

type SpeedRow struct {
	Model        string  `json:"model"`
	DisplayName  string  `json:"displayName,omitempty"`
	Adapter      string  `json:"adapter,omitempty"`
	Samples      int     `json:"samples"`
	MedianTPS    float64 `json:"medianTps"`
	MedianTTFTMS int64   `json:"medianTtftMs"`
	AvgOutput    int     `json:"avgOutput"`
}

type SummaryResponse struct {
	Period         string          `json:"period"`
	Hourly         bool            `json:"hourly"`
	Currency       string          `json:"currency"`
	USDToCNY       float64         `json:"usdToCny"`
	Totals         Totals          `json:"totals"`
	ActiveTopics   int             `json:"activeTopics"`
	Buckets        []Bucket        `json:"buckets"`
	ByAgent        []AgentGroup    `json:"byAgent"`
	ByModel        []ModelGroup    `json:"byModel"`
	ByProject      []ProjectGroup  `json:"byProject"`
	ByTopic        []TopicGroup    `json:"byTopic"`
	ByHour         []HourBucket    `json:"byHour"`
	Speeds         []SpeedRow      `json:"speeds"`
	UnpricedModels []string        `json:"unpricedModels"`
	PriceSources   []CostBreakdown `json:"priceSources"`
	Billing        []CostBreakdown `json:"billing"`
}

// Filter restricts ledger rows and heatmap computations.
type Filter struct {
	AgentID   string
	Model     string
	ProjectID string
	TopicID   string
	Status    string // all | ok | error
	Day       string // YYYY-MM-DD in loc
	Query     string
	SplitBy   string // model | agent | project
	Loc       *time.Location
}

type LedgerRow struct {
	MessageID        string    `json:"messageId"`
	TopicID          string    `json:"topicId"`
	TopicTitle       string    `json:"topicTitle"`
	Channel          string    `json:"channel"`
	AgentID          string    `json:"agentId"`
	AgentName        string    `json:"agentName"`
	AgentAvatar      string    `json:"agentAvatar,omitempty"`
	AgentColor       string    `json:"agentColor,omitempty"`
	Adapter          string    `json:"adapter,omitempty"`
	Model            string    `json:"model"`
	ProjectID        string    `json:"projectId,omitempty"`
	ProjectName      string    `json:"projectName,omitempty"`
	Status           string    `json:"status"`
	ErrorText        string    `json:"errorText,omitempty"`
	InputTokens      int       `json:"inputTokens"`
	OutputTokens     int       `json:"outputTokens"`
	CacheReadTokens  int       `json:"cacheReadTokens"`
	CacheWriteTokens int       `json:"cacheWriteTokens"`
	ReasoningTokens  int       `json:"reasoningTokens"`
	TotalTokens      int       `json:"totalTokens"`
	CostUSD          float64   `json:"costUsd"`
	PriceSource      string    `json:"priceSource"`
	BillingKind      string    `json:"billingKind"`
	MixedEstimate    bool      `json:"mixedEstimate,omitempty"`
	DurationMS       int64     `json:"durationMs"`
	APIDurationMS    int64     `json:"apiDurationMs,omitempty"`
	ToolDurationMS   int64     `json:"toolDurationMs,omitempty"`
	TTFTMS           int64     `json:"ttftMs"`
	TPS              float64   `json:"tps"`
	ToolCalls        int       `json:"toolCalls"`
	CreatedAt        time.Time `json:"createdAt"`
}

type SplitSeries struct {
	Key     string    `json:"key"`
	Label   string    `json:"label"`
	Color   string    `json:"color,omitempty"`
	Total   float64   `json:"total"`
	Tokens  int       `json:"tokens"`
	Calls   int       `json:"calls"`
	CostUSD float64   `json:"costUsd"`
	Values  []int     `json:"values"` // tokens aligned with Buckets
	Costs   []float64 `json:"costs"`  // USD aligned with Buckets
	Counts  []int     `json:"counts"` // calls aligned with Buckets
}

type FilterOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Count int    `json:"count"`
}

type LedgerResponse struct {
	Period    string         `json:"period"`
	Hourly    bool           `json:"hourly"`
	Currency  string         `json:"currency"`
	USDToCNY  float64        `json:"usdToCny"`
	Totals    Totals         `json:"totals"`
	TotalRows int            `json:"totalRows"`
	Offset    int            `json:"offset"`
	Limit     int            `json:"limit"`
	Rows      []LedgerRow    `json:"rows"`
	Buckets   []Bucket       `json:"buckets"`
	SplitBy   string         `json:"splitBy"`
	Series    []SplitSeries  `json:"series"`
	Speeds    []SpeedRow     `json:"speeds"`
	Agents    []FilterOption `json:"agents"`
	Models    []FilterOption `json:"models"`
	Projects  []FilterOption `json:"projects"`
}

type HeatmapDay struct {
	Date    string  `json:"date"` // YYYY-MM-DD
	Tokens  int     `json:"tokens"`
	Calls   int     `json:"calls"`
	CostUSD float64 `json:"costUsd"`
}

type HeatmapResponse struct {
	StartDate string       `json:"startDate"`
	EndDate   string       `json:"endDate"`
	Days      []HeatmapDay `json:"days"`
	MaxTokens int          `json:"maxTokens"`
	MaxCalls  int          `json:"maxCalls"`
	MaxCost   float64      `json:"maxCost"`
}

type enrichedRow struct {
	raw            store.UsageCallRow
	model          string
	priceKey       string
	adapter        string
	in             int
	out            int
	cacheRead      int
	cacheWrite     int
	reasoning      int
	total          int
	costUSD        float64
	priced         bool
	priceSource    string
	billingKind    string
	mixedEstimate  bool
	durationMS     int64
	apiDurationMS  int64
	toolDurationMS int64
	ttftMS         int64
	tps            float64
	toolCalls      int
	isErr          bool
}
