package main

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"remoteassist/server/internal/config"
	"remoteassist/server/internal/database"
	"remoteassist/server/internal/httpapi"
	"remoteassist/server/internal/identity"
	"remoteassist/server/internal/session"
)

func main() {
	cfg := config.FromEnv()
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: cfg.LogLevel}))
	if err := cfg.Validate(); err != nil {
		logger.Error("signaling configuration is invalid", "error", err)
		os.Exit(1)
	}
	tlsConfig, err := cfg.ServerTLSConfig()
	if err != nil {
		logger.Error("TLS configuration is invalid", "error", err)
		os.Exit(1)
	}
	store := session.NewStore(session.StoreConfig{
		CodeTTL:         cfg.CodeTTL,
		ActiveTTL:       cfg.ActiveSessionTTL,
		CleanupInterval: 30 * time.Second,
		Now:             time.Now,
	})
	identityStore, db, err := identityStoreFromConfig(context.Background(), cfg, logger)
	if err != nil {
		logger.Error("identity store initialization failed", "error", err)
		os.Exit(1)
	}
	if db != nil {
		defer db.Close()
	}
	if err := identity.BootstrapLocalAdmin(context.Background(), identityStore, os.Getenv("LOCAL_ADMIN_SEED_FILE"), cfg.Addr, cfg.DatabaseURL); err != nil {
		logger.Error("local administrator initialization failed", "error", err)
		os.Exit(1)
	}
	identityService, err := identity.NewService(identityStore, identity.ServiceConfig{
		AccessSecret:       cfg.JWTSecret,
		RefreshSecret:      cfg.RefreshTokenSecret,
		AccessTTL:          cfg.AccessTokenTTL,
		RefreshTTL:         cfg.RefreshTokenTTL,
		DeviceOfflineAfter: cfg.DeviceOfflineAfter,
		Now:                time.Now,
	})
	if err != nil {
		logger.Error("identity service initialization failed", "error", err)
		os.Exit(1)
	}

	app := httpapi.NewServer(cfg, store, logger, identityService)
	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           app.Routes(),
		TLSConfig:         tlsConfig,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	srv.RegisterOnShutdown(app.CloseWebSockets)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		logger.Info("signaling server started", "addr", cfg.Addr, "tls", tlsConfig != nil)
		serve := srv.ListenAndServe
		if tlsConfig != nil {
			serve = func() error { return srv.ListenAndServeTLS("", "") }
		}
		if err := serve(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("signaling server failed", "error", err)
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	app.CloseWebSockets()
	shutdownErr := srv.Shutdown(shutdownCtx)
	store.Shutdown()
	if shutdownErr != nil {
		logger.Error("graceful shutdown failed", "error", shutdownErr)
		os.Exit(1)
	}
	logger.Info("signaling server stopped")
}

func identityStoreFromConfig(ctx context.Context, cfg config.Config, logger *slog.Logger) (identity.Store, *sql.DB, error) {
	if cfg.DatabaseURL == "" {
		logger.Warn("DATABASE_URL is not set; using in-memory auth/device store")
		return identity.NewMemoryStore(), nil, nil
	}
	db, err := identity.OpenPostgres(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, nil, err
	}
	if err := database.VerifyMigrations(ctx, db); err != nil {
		_ = db.Close()
		return nil, nil, err
	}
	if err := database.VerifyRuntimePermissions(ctx, db); err != nil {
		_ = db.Close()
		return nil, nil, err
	}
	return identity.NewPostgresStore(db), db, nil
}
