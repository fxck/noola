package noola

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"time"
)

// CompanyInput is one of your clients as a SNAPSHOT, keyed by your stable id (never by name — two
// clients may share one).
//
// Members and Projects are whole-list replacements with a deliberate nil / empty distinction:
//   - nil            → leave what Noola has unchanged (e.g. a spend-only update)
//   - empty, non-nil → remove all of them
//   - non-empty      → exactly this list (synced members missing from it are unlinked; projects
//     missing from it are deleted). Members added by hand in Noola are never touched.
type CompanyInput struct {
	ExternalID string
	// Name; "" leaves it unchanged (a new company without a name is named after its external id).
	Name string
	// AvgMonthlySpend; nil leaves it unchanged.
	AvgMonthlySpend *float64
	// Currency, ISO 4217 (e.g. "EUR"); "" leaves it unchanged.
	Currency string
	// Billing is what the client has paid. It replaces the stored billing as a whole; nil leaves it unchanged.
	Billing *Billing
	// RegisteredAt is the client's signup in your system; nil leaves it unchanged.
	RegisteredAt *time.Time
	// MarketingSource is where the client came from; "" leaves it unchanged.
	MarketingSource string
	// Status is StatusActive or StatusBanned; "" leaves it unchanged. Sync a banned client with StatusBanned, because
	// RemoveCompany would drop its projects.
	Status   Status
	Members  []Member
	Projects []Project
}

// Status is whether a person or a client may use your system.
type Status string

const (
	StatusActive Status = "active"
	StatusBanned Status = "banned"
)

// Billing is what a client has paid. Noola derives PaymentStatus from it.
type Billing struct {
	FirstTopUpAt *time.Time `json:"first_top_up_at"`
	// LastTopUpAt is required when TopUpCount isn't 0.
	LastTopUpAt *time.Time `json:"last_top_up_at"`
	// TopUpCount is the number of paid top-ups. Zero means that the client never paid.
	TopUpCount int `json:"top_up_count"`
	// TotalTopUp is the sum of paid top-ups, without promo credit.
	TotalTopUp float64 `json:"total_top_up"`
	// LastSpendAt is when the client last used paid credit. Promo credit doesn't count.
	LastSpendAt *time.Time `json:"last_spend_at"`
	AutoTopUp   *bool      `json:"auto_top_up"`
	// Credit and PromoCredit are the current balances. They can be negative.
	Credit      *float64 `json:"credit"`
	PromoCredit *float64 `json:"promo_credit"`
}

// Member links a person (by their external id — upsert the person first) to the client.
type Member struct {
	ExternalID string `json:"external_id"`
	// Role, e.g. "owner", "admin", "developer" — filterable in Noola audiences.
	Role string `json:"role,omitempty"`
	// Permissions is what the person may do in the client, e.g. PermissionViewFinances. Filterable in Noola audiences.
	// A non-nil list replaces the stored one, so send an empty list to clear it. nil leaves it unchanged.
	Permissions []string `json:"permissions"`
	// JoinedAt is when the person joined the client. The person's oldest membership becomes their primary company.
	JoinedAt *time.Time `json:"joined_at,omitempty"`
}

// Permissions that Noola audiences offer as filter options.
const (
	PermissionViewFinances   = "view_finances"
	PermissionEditFinances   = "edit_finances"
	PermissionCreateProjects = "create_projects"
)

// Project is one of the client's projects with its FULL service list.
type Project struct {
	ExternalID      string   `json:"external_id"`
	Name            string   `json:"name,omitempty"`
	Status          string   `json:"status,omitempty"`
	AvgMonthlySpend *float64 `json:"avg_monthly_spend,omitempty"`
	// Services replace the project's previous list on every sync (nil = none).
	Services []Service `json:"services"`
}

// Service is one service of a project. Type is the RESOLVED service type exactly as the platform has
// it — "ubuntu/nodejs@22", "postgresql:ha@16", "php-nginx@8.4+1.22", "object-storage" — Noola
// derives technology, version, OS and HA mode from it (send the deployed version, not "@latest").
type Service struct {
	Type       string `json:"type"`
	Hostname   string `json:"hostname,omitempty"`
	ExternalID string `json:"external_id,omitempty"`
}

// MarshalJSON keeps the nil (omit → unchanged) vs empty (send [] → clear) distinction that plain
// `omitempty` would lose.
func (c CompanyInput) MarshalJSON() ([]byte, error) {
	m := map[string]any{"external_id": c.ExternalID}
	if c.Name != "" {
		m["name"] = c.Name
	}
	if c.AvgMonthlySpend != nil {
		m["avg_monthly_spend"] = *c.AvgMonthlySpend
	}
	if c.Currency != "" {
		m["currency"] = c.Currency
	}
	if c.Billing != nil {
		m["billing"] = c.Billing
	}
	if c.RegisteredAt != nil {
		m["registered_at"] = c.RegisteredAt
	}
	if c.MarketingSource != "" {
		m["marketing_source"] = c.MarketingSource
	}
	if c.Status != "" {
		m["status"] = c.Status
	}
	if c.Members != nil {
		m["members"] = c.Members
	}
	if c.Projects != nil {
		projects := make([]Project, len(c.Projects))
		for i, p := range c.Projects {
			if p.Services == nil {
				p.Services = []Service{}
			}
			projects[i] = p
		}
		m["projects"] = projects
	}
	return json.Marshal(m)
}

// Company is a client as Noola holds it.
type Company struct {
	ID              string   `json:"id"`
	ExternalID      string   `json:"external_id"`
	Name            string   `json:"name"`
	AvgMonthlySpend *float64 `json:"avg_monthly_spend"`
	Currency        *string  `json:"currency"`
	// AccountStatus: "customer" (synced, live), "banned", "former" (removed in your system), "other".
	AccountStatus string `json:"account_status"`
	// PaymentStatus: "paying" (a top-up or paid spend in the last 3 months), "lapsed", "never_paid"; nil until billing is sent.
	PaymentStatus   *string          `json:"payment_status"`
	Billing         *Billing         `json:"billing"`
	RegisteredAt    *time.Time       `json:"registered_at"`
	MarketingSource *string          `json:"marketing_source"`
	SyncedAt        *time.Time       `json:"synced_at"`
	SyncRemovedAt   *time.Time       `json:"sync_removed_at"`
	Members         []CompanyMember  `json:"members"`
	Projects        []CompanyProject `json:"projects"`
}

// CompanyMember is a member as stored (Source "sync" = from the API, "manual" = linked by an agent).
type CompanyMember struct {
	ExternalID  *string  `json:"external_id"`
	Email       *string  `json:"email"`
	Name        string   `json:"name"`
	Role        string   `json:"role"`
	Permissions []string `json:"permissions"`
	Source      string   `json:"source"`
}

// CompanyProject is a project as stored, with its parsed services.
type CompanyProject struct {
	ExternalID      string          `json:"external_id"`
	Name            string          `json:"name"`
	Status          string          `json:"status"`
	AvgMonthlySpend *float64        `json:"avg_monthly_spend"`
	Services        []StoredService `json:"services"`
}

// StoredService is a service with what Noola parsed from its type.
type StoredService struct {
	Type       string `json:"type"`
	Hostname   string `json:"hostname"`
	Technology string `json:"technology"`
	Version    string `json:"version"`
	OS         string `json:"os"`
	Mode       string `json:"mode"`
}

// UpsertCompanyResult is the outcome of UpsertCompany.
type UpsertCompanyResult struct {
	Company Company `json:"company"`
	Created bool    `json:"created"`
	// UnknownMembers are member external ids that matched no person — upsert them first.
	UnknownMembers []string `json:"unknown_members"`
}

// UpsertCompany applies one client snapshot.
func (c *Client) UpsertCompany(ctx context.Context, in CompanyInput) (*UpsertCompanyResult, error) {
	if in.ExternalID == "" {
		return nil, errors.New("noola: CompanyInput.ExternalID is required")
	}
	var out UpsertCompanyResult
	if err := c.do(ctx, "POST", "/v1/public/companies/upsert", nil, in, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// CompanyRowResult is one row of a bulk company sync.
type CompanyRowResult struct {
	Index      int     `json:"index"`
	ExternalID *string `json:"external_id"`
	// Status: "created", "updated", "invalid", "error" (a concurrent write — retry the row).
	Status         string          `json:"status"`
	CompanyID      string          `json:"company_id,omitempty"`
	UnknownMembers []string        `json:"unknown_members,omitempty"`
	Error          json.RawMessage `json:"error,omitempty"`
}

// BulkCompaniesResult aggregates a bulk company sync.
type BulkCompaniesResult struct {
	Created int                `json:"created"`
	Updated int                `json:"updated"`
	Invalid int                `json:"invalid"`
	Errors  int                `json:"errors"`
	Results []CompanyRowResult `json:"results"`
}

// MaxCompaniesPerRequest is the server's bulk limit; BulkUpsertCompanies splits larger slices.
const MaxCompaniesPerRequest = 200

// BulkUpsertCompanies applies any number of client snapshots, in requests of up to
// MaxCompaniesPerRequest; per-row outcomes in Results.
func (c *Client) BulkUpsertCompanies(ctx context.Context, companies []CompanyInput) (*BulkCompaniesResult, error) {
	total := &BulkCompaniesResult{Results: make([]CompanyRowResult, 0, len(companies))}
	for start := 0; start < len(companies); start += MaxCompaniesPerRequest {
		end := min(start+MaxCompaniesPerRequest, len(companies))
		var part BulkCompaniesResult
		body := map[string]any{"companies": companies[start:end]}
		if err := c.do(ctx, "POST", "/v1/public/companies/bulk", nil, body, &part); err != nil {
			return total, err
		}
		total.Created += part.Created
		total.Updated += part.Updated
		total.Invalid += part.Invalid
		total.Errors += part.Errors
		for _, r := range part.Results {
			r.Index += start
			total.Results = append(total.Results, r)
		}
	}
	return total, nil
}

// GetCompany returns the client with this external id (IsNotFound when unknown).
func (c *Client) GetCompany(ctx context.Context, externalID string) (*Company, error) {
	var out struct {
		Company Company `json:"company"`
	}
	if err := c.do(ctx, "GET", "/v1/public/companies", url.Values{"external_id": {externalID}}, nil, &out); err != nil {
		return nil, err
	}
	return &out.Company, nil
}

// RemoveCompany marks a client deleted in your system. Soft: the company stays (AccountStatus
// "former"); its projects are deleted so they stop counting in technology audiences.
func (c *Client) RemoveCompany(ctx context.Context, externalID string) (*Company, error) {
	var out struct {
		Company Company `json:"company"`
	}
	if err := c.do(ctx, "POST", "/v1/public/companies/remove", nil, map[string]string{"external_id": externalID}, &out); err != nil {
		return nil, err
	}
	return &out.Company, nil
}
