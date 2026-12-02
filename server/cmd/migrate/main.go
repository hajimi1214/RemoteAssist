package main

import (
	"context"
	"log"
	"os"
	"time"

	"remoteassist/server/internal/database"
	"remoteassist/server/internal/identity"
)

func main() {
	databaseURL := os.Getenv("MIGRATION_DATABASE_URL")
	if databaseURL == "" {
		log.Fatal("MIGRATION_DATABASE_URL is required")
	}
	runtimeRole := os.Getenv("SIGNALING_DB_USER")
	if runtimeRole == "" {
		log.Fatal("SIGNALING_DB_USER is required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	db, err := identity.OpenPostgres(ctx, databaseURL)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	if err := database.RunMigrations(ctx, db); err != nil {
		log.Fatal(err)
	}
	if err := database.GrantRuntimePermissions(ctx, db, runtimeRole); err != nil {
		log.Fatal(err)
	}
	log.Print("migrations applied")
}
